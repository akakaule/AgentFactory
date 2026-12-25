import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

const TRACKED_TEST_RE = /^packages\/(?:(?!node_modules\/|dist\/).)*\.test\.tsx?$/;
const SHARD_COUNT = 4;

const toPosix = (p) => p.replaceAll('\\', '/');
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hashList = (files) => createHash('sha256').update(JSON.stringify(files)).digest('hex');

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

  process.stdout.write(`files=${JSON.stringify(reported)}\nall_hash=${hashList(allFiles)}\n`);
}

function runVerify(root) {
  const hashes = [];
  const seen = new Map();
  const duplicates = [];
  const counts = [];

  for (let i = 1; i <= SHARD_COUNT; i++) {
    const hash = (process.env[`ALL_${i}`] || '').trim();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`Missing or invalid ALL_${i} hash`);
    hashes.push(hash);

    const raw = process.env[`SHARD_${i}`];
    if (!raw) throw new Error(`Missing SHARD_${i} output`);
    const files = JSON.parse(raw);
    if (!Array.isArray(files) || files.length === 0 || !files.every((f) => typeof f === 'string')) {
      throw new Error(`SHARD_${i} must be a non-empty JSON array of paths`);
    }
    counts.push(files.length);

    for (const file of files) {
      const prev = seen.get(file);
      if (prev) duplicates.push(`${file} (${prev}, SHARD_${i})`);
      else seen.set(file, `SHARD_${i}`);
    }
  }

  if (new Set(hashes).size !== 1) {
    throw new Error(`Shards disagreed on the full Vitest file list: ${hashes.join(', ')}`);
  }
  if (duplicates.length > 0) {
    throw new Error(`Duplicate files across shards (${duplicates.length}): ${duplicates.join(', ')}`);
  }

  const union = [...seen.keys()].sort(cmp);
  const unionHash = hashList(union);
  if (unionHash !== hashes[0]) {
    throw new Error(
      `Disjoint union of shards (${union.length} files, ${unionHash}) does not match full Vitest list (${hashes[0]})`,
    );
  }

  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'packages'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .map(toPosix)
    .filter((rel) => TRACKED_TEST_RE.test(rel))
    .sort(cmp);

  const missingTracked = tracked.filter((f) => !seen.has(f));
  if (missingTracked.length > 0) {
    throw new Error(`Tracked test files missing from Vitest discovery (${missingTracked.length}): ${missingTracked.join(', ')}`);
  }

  console.log(
    `Verified ${union.length} test files: each test file was given to exactly one shard and reported by it (${counts.join('+')}).`,
  );
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'report') runReport(rest, process.cwd());
else if (command === 'verify') runVerify(process.cwd());
else {
  console.error('Usage: node .github/scripts/shard-tests.mjs <report|verify> ...');
  process.exit(1);
}
