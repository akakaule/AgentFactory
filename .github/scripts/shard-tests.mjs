import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';

const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const IGNORED_DIRS = new Set(['node_modules', 'dist']);
const SHARD_COUNT = 4;

const toPosix = (p) => p.replaceAll('\\', '/');
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function parsePathArray(name, raw) {
  if (!raw) throw new Error(`Missing ${name} output`);
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((f) => typeof f === 'string')) {
    throw new Error(`${name} must be a non-empty JSON array of paths`);
  }
  return parsed;
}

function runReport([reportPath, manifestPath], root) {
  if (!reportPath || !manifestPath) {
    throw new Error('Usage: shard-tests.mjs report <vitest-json> <manifest-txt>');
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (!report.success || report.numFailedTestSuites !== 0 || report.numFailedTests !== 0) {
    throw new Error(
      `Vitest report is not green (success=${report.success}, failedSuites=${report.numFailedTestSuites}, failedTests=${report.numFailedTests})`,
    );
  }

  const allFiles = readFileSync(manifestPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .sort(cmp);
  const allSet = new Set(allFiles);
  if (allSet.size === 0 || allSet.size !== allFiles.length) {
    throw new Error(`Invalid Vitest shard manifest (${allFiles.length} entries, ${allSet.size} unique)`);
  }

  const reported = [];
  const seen = new Set();
  for (const result of report.testResults ?? []) {
    const rel = toPosix(relative(root, result.name));
    if (!allSet.has(rel)) throw new Error(`Reported file not in Vitest manifest: ${rel}`);
    if (seen.has(rel)) throw new Error(`Duplicate file in Vitest report: ${rel}`);
    seen.add(rel);
    reported.push(rel);
  }
  reported.sort(cmp);

  process.stdout.write(`files=${JSON.stringify(reported)}\nall=${JSON.stringify(allFiles)}\n`);
}

function writeSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  appendFileSync(summaryPath, `### Test shard coverage\n\n${lines.join('\n')}\n\n`, 'utf8');
}

function runVerify(root) {
  const allLists = [];
  const shardLists = [];
  for (let i = 1; i <= SHARD_COUNT; i++) {
    allLists.push(parsePathArray(`ALL_${i}`, process.env[`ALL_${i}`]).slice().sort(cmp));
    shardLists.push(parsePathArray(`SHARD_${i}`, process.env[`SHARD_${i}`]));
  }

  const canonicalAll = JSON.stringify(allLists[0]);
  const listMismatches = [];
  for (let i = 1; i < SHARD_COUNT; i++) {
    if (JSON.stringify(allLists[i]) !== canonicalAll) {
      const baseSet = new Set(allLists[0]);
      const otherSet = new Set(allLists[i]);
      const onlyBase = allLists[0].filter((f) => !otherSet.has(f));
      const onlyOther = allLists[i].filter((f) => !baseSet.has(f));
      listMismatches.push(
        `ALL_1 vs ALL_${i + 1}: only in ALL_1=[${onlyBase.join(', ')}], only in ALL_${i + 1}=[${onlyOther.join(', ')}]`,
      );
    }
  }

  const discoveredSet = new Set(allLists.flat());
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'packages'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .map(toPosix)
    .filter((rel) => {
      const parts = rel.split('/');
      if (parts.some((part) => IGNORED_DIRS.has(part))) return false;
      return TEST_FILE_RE.test(parts[parts.length - 1] ?? '');
    })
    .sort(cmp);

  const expected = [...new Set([...discoveredSet, ...tracked])].sort(cmp);
  const seen = new Map();
  const duplicates = [];
  const unknown = [];
  const counts = shardLists.map((s) => s.length);
  const givenOut = counts.reduce((a, b) => a + b, 0);

  for (let i = 0; i < SHARD_COUNT; i++) {
    const label = `test-${i + 1}`;
    for (const file of shardLists[i]) {
      if (!discoveredSet.has(file)) {
        unknown.push(`${file} (${label})`);
        continue;
      }
      const prev = seen.get(file);
      if (prev) duplicates.push(`${file} (${prev}, ${label})`);
      else seen.set(file, label);
    }
  }

  const missing = expected.filter((f) => !seen.has(f));
  const ok = missing.length === 0 && duplicates.length === 0 && unknown.length === 0 && listMismatches.length === 0;

  if (ok) {
    const line = `${expected.length} test files found, ${givenOut} given out, ${counts.join(' + ')}, none missing, none twice`;
    console.log(line);
    writeSummary([line]);
    return;
  }

  const line =
    `${expected.length} test files found, ${givenOut} given out, ${counts.join(' + ')}, ` +
    `${missing.length} missing, ${duplicates.length} twice, ${unknown.length} unknown`;
  const details = [line];
  if (missing.length > 0) details.push(`- **Missing (${missing.length}):** ${missing.join(', ')}`);
  if (duplicates.length > 0) details.push(`- **Twice (${duplicates.length}):** ${duplicates.join(', ')}`);
  if (unknown.length > 0) details.push(`- **Unknown (${unknown.length}):** ${unknown.join(', ')}`);
  if (listMismatches.length > 0) details.push(`- **Full-list mismatch:** ${listMismatches.join('; ')}`);

  console.error(details.join('\n'));
  writeSummary(details);
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'report') runReport(rest, process.cwd());
else if (command === 'verify') runVerify(process.cwd());
else {
  console.error('Usage: node .github/scripts/shard-tests.mjs <report|verify> ...');
  process.exit(1);
}
