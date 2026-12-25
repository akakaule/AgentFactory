import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, posix } from 'node:path';

const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const IGNORED_DIRS = new Set(['node_modules', 'dist']);

// Slowest test files placed across the 4 shards first so no shard gets two
// heavy files back-to-back. Seeds are purely for balance: any renamed or
// deleted seed is skipped, and every discovered test file is still assigned.
const FOUR_SHARD_SEEDS = [
  ['packages/cli/test/restart.test.ts'],
  ['packages/cli/test/commandsTogether.test.ts'],
  ['packages/mcp/test/taskGit.test.ts', 'packages/cli/test/stateFile.test.ts'],
  ['packages/web/test/client/LiveView.test.tsx', 'packages/cli/test/processIdentity.test.ts'],
];

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function discoverDiskTestFiles(root) {
  const packagesDir = resolve(root, 'packages');
  const found = [];

  function walk(absDir, relDir) {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(resolve(absDir, entry.name), posix.join(relDir, entry.name));
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        found.push(posix.join(relDir, entry.name));
      }
    }
  }

  walk(packagesDir, 'packages');
  return found.filter((f) => f !== 'packages/core/test/transitions.test.ts').sort(cmp);
}

function discoverTrackedTestFiles(root) {
  const raw = execFileSync('git', ['ls-files', '-z', '--', 'packages'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return raw
    .split('\0')
    .filter(Boolean)
    .map(toPosix)
    .filter((rel) => {
      const parts = rel.split('/');
      if (parts.some((part) => IGNORED_DIRS.has(part))) return false;
      return TEST_FILE_RE.test(parts[parts.length - 1] ?? '');
    })
    .sort(cmp);
}

function assignShards(files, total) {
  const shards = Array.from({ length: total }, () => []);
  const fileShard = new Map();

  if (total === FOUR_SHARD_SEEDS.length) {
    const fileSet = new Set(files);
    for (let i = 0; i < total; i++) {
      for (const seed of FOUR_SHARD_SEEDS[i]) {
        if (fileSet.has(seed) && !fileShard.has(seed)) {
          shards[i].push(seed);
          fileShard.set(seed, i);
        }
      }
    }
  }

  // Vitest matches absolute CLI filter paths with `startsWith`, so if one path
  // is a prefix of another (e.g. `foo.test.ts` and `foo.test.tsx`) keep them
  // in the same shard so neither can be matched by two different shards.
  const placed = [...fileShard.keys()].sort(cmp);
  let nextIdx = 0;

  for (const file of files) {
    if (fileShard.has(file)) continue;

    let target = -1;
    for (const prev of placed) {
      if (file.startsWith(prev) || prev.startsWith(file)) {
        target = fileShard.get(prev);
        break;
      }
    }
    if (target === -1) {
      target = nextIdx % total;
      nextIdx += 1;
    }

    shards[target].push(file);
    fileShard.set(file, target);
    placed.push(file);
  }

  return shards;
}

function parseShardArgs(shardStr, totalStr) {
  const shard = Number.parseInt(shardStr, 10);
  const total = Number.parseInt(totalStr, 10);
  if (!Number.isInteger(shard) || !Number.isInteger(total) || total < 1 || shard < 1 || shard > total) {
    throw new Error(`Invalid shard arguments: shard=${shardStr} total=${totalStr}`);
  }
  return { shard, total };
}

function runList(args, root) {
  let absolute = false;
  const positional = [];
  for (const arg of args) {
    if (arg === '--absolute') absolute = true;
    else positional.push(arg);
  }
  const { shard, total } = parseShardArgs(positional[0], positional[1]);
  const allFiles = discoverDiskTestFiles(root);
  const chosen = assignShards(allFiles, total)[shard - 1];
  const out = absolute ? chosen.map((rel) => toPosix(resolve(root, rel))) : chosen;
  process.stdout.write(`${out.join('\n')}\n`);
}

function runCheckReport(args, root) {
  const { shard, total } = parseShardArgs(args[0], args[1]);
  const reportPath = args[2];
  if (!reportPath) {
    throw new Error('Usage: shard-tests.mjs check-report <shard> <total> <report-path>');
  }

  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (!report.success || report.numFailedTestSuites !== 0 || report.numFailedTests !== 0) {
    throw new Error(
      `Vitest report for shard ${shard}/${total} is not green ` +
        `(success=${report.success}, failedSuites=${report.numFailedTestSuites}, failedTests=${report.numFailedTests})`,
    );
  }

  const expected = assignShards(discoverDiskTestFiles(root), total)[shard - 1];
  const expectedSet = new Set(expected);

  const seen = new Set();
  const duplicates = [];
  for (const result of report.testResults ?? []) {
    const rel = toPosix(relative(root, result.name));
    if (seen.has(rel)) duplicates.push(rel);
    seen.add(rel);
  }

  const missing = expected.filter((f) => !seen.has(f));
  const extra = [...seen].filter((f) => !expectedSet.has(f)).sort(cmp);

  if (duplicates.length > 0 || missing.length > 0 || extra.length > 0) {
    throw new Error(
      `Shard ${shard}/${total} file mismatch: ` +
        `duplicates=${JSON.stringify(duplicates)} missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}`,
    );
  }

  const sorted = [...seen].sort(cmp);
  process.stdout.write(`${JSON.stringify(sorted)}\n`);
}

function runVerifyAll(root) {
  const count = Number.parseInt(process.env.SHARD_COUNT || '4', 10);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Invalid SHARD_COUNT=${process.env.SHARD_COUNT}`);
  }

  const expectedFiles = discoverTrackedTestFiles(root);
  const expectedSet = new Set(expectedFiles);
  const seen = new Map();
  const duplicates = [];
  const unknown = [];
  const counts = [];

  for (let i = 1; i <= count; i++) {
    const key = `SHARD_${i}`;
    const raw = process.env[key];
    if (!raw) {
      throw new Error(`Missing output for ${key}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((item) => typeof item === 'string')) {
      throw new Error(`${key} must be a non-empty JSON array of file paths`);
    }
    counts.push(parsed.length);

    for (const file of parsed) {
      if (!expectedSet.has(file)) {
        unknown.push(`${key}:${file}`);
        continue;
      }
      const prev = seen.get(file);
      if (prev) {
        duplicates.push(`${file} (${prev}, ${key})`);
      } else {
        seen.set(file, key);
      }
    }
  }

  const missing = expectedFiles.filter((f) => !seen.has(f));
  if (duplicates.length > 0 || unknown.length > 0 || missing.length > 0) {
    console.error('Test file coverage check failed:');
    if (missing.length > 0) console.error(`  Missing (${missing.length}): ${missing.join(', ')}`);
    if (duplicates.length > 0) console.error(`  Duplicate (${duplicates.length}): ${duplicates.join(', ')}`);
    if (unknown.length > 0) console.error(`  Unknown (${unknown.length}): ${unknown.join(', ')}`);
    process.exit(1);
  }

  console.log(
    `Verified ${expectedFiles.length} test files ran exactly once across ${count} shards (${counts.join('+')}).`,
  );
}

const [command, ...rest] = process.argv.slice(2);
const root = process.cwd();

switch (command) {
  case 'list':
    runList(rest, root);
    break;
  case 'check-report':
    runCheckReport(rest, root);
    break;
  case 'verify-all':
    runVerifyAll(root);
    break;
  default:
    console.error('Usage: node .github/scripts/shard-tests.mjs <list|check-report|verify-all> ...');
    process.exit(1);
}
