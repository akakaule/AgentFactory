import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  UNVERSIONED, BUILD_VERSION_ENV, normalizeVersion, describeCheckout, resolveBuildVersion,
  writeBuildStamp, readBuildStamp, versionLabel, buildMismatchNote, buildVersion,
} from '../src/buildVersion.js';

describe('normalizeVersion', () => {
  it('reads a release tag and what git describes some commits after it', () => {
    expect(normalizeVersion('v0.1.0')).toBe('0.1.0');
    expect(normalizeVersion('v0.1.0-3-gabc1234')).toBe('0.1.0-3-gabc1234');
    expect(normalizeVersion('v12.4.10\n')).toBe('12.4.10');
    expect(normalizeVersion('1.2.3-rc.1')).toBe('1.2.3-rc.1');
  });

  it('refuses anything that is not three numbers with an optional suffix', () => {
    for (const text of ['', '   ', 'abc1234', 'v1.2', 'release-7', 'v1.2.3.4', 'v1.2.3 extra', 'pr-media', null, undefined]) {
      expect(normalizeVersion(text)).toBeNull();
    }
  });
});

describe('resolveBuildVersion', () => {
  it('takes the version git describes for the checkout', () => {
    expect(resolveBuildVersion({ env: {}, describe: () => 'v0.4.0-2-gdeadbee' })).toBe('0.4.0-2-gdeadbee');
  });

  it('lets a version already set in the environment win', () => {
    expect(resolveBuildVersion({ env: { [BUILD_VERSION_ENV]: 'v9.9.9' }, describe: () => 'v0.4.0' })).toBe('9.9.9');
  });

  it('passes over an environment value that is not a version', () => {
    expect(resolveBuildVersion({ env: { [BUILD_VERSION_ENV]: 'latest' }, describe: () => 'v0.4.0' })).toBe('0.4.0');
    expect(resolveBuildVersion({ env: { [BUILD_VERSION_ENV]: '  ' }, describe: () => 'v0.4.0' })).toBe('0.4.0');
  });

  it('marks a build unversioned when git has no tag to describe it with', () => {
    expect(resolveBuildVersion({ env: {}, describe: () => null })).toBe(UNVERSIONED);
    expect(resolveBuildVersion({ env: {}, describe: () => 'abc1234' })).toBe(UNVERSIONED);
  });
});

describe('describeCheckout (real git)', () => {
  let dir: string;
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = (cwd: string, name: string): void => {
    writeFileSync(join(cwd, name), name);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', name);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'af-build-version-'));
    git(dir, 'init', '-q', '-b', 'main');
    commit(dir, 'one');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('finds nothing in a checkout without tags', () => {
    expect(describeCheckout(dir)).toBeNull();
    expect(resolveBuildVersion({ dir, env: {} })).toBe(UNVERSIONED);
  });

  it('reads the tag on a tagged commit', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    expect(resolveBuildVersion({ dir, env: {} })).toBe('0.1.0');
  });

  it('tells a build some commits past the tag from the tagged one', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    commit(dir, 'two');
    commit(dir, 'three');
    const sha = git(dir, 'rev-parse', '--short', 'HEAD');
    const version = resolveBuildVersion({ dir, env: {} });
    expect(version).toMatch(/^0\.1\.0-2-g[0-9a-f]+$/);
    expect(version.endsWith(sha.slice(0, 7)) || sha.startsWith(version.split('-g')[1]!)).toBe(true);
  });

  it('passes over a nearer tag that is not a version', () => {
    git(dir, 'tag', '-a', 'v0.2.0', '-m', 'AgentFactory v0.2.0');
    commit(dir, 'two');
    git(dir, 'tag', 'pr-media');
    expect(resolveBuildVersion({ dir, env: {} })).toMatch(/^0\.2\.0-1-g[0-9a-f]+$/);
  });

  it('works from a subdirectory of the checkout', () => {
    git(dir, 'tag', '-a', 'v0.3.0', '-m', 'AgentFactory v0.3.0');
    const sub = join(dir, 'packages', 'core', 'dist');
    mkdirSync(sub, { recursive: true });
    expect(resolveBuildVersion({ dir: sub, env: {} })).toBe('0.3.0');
  });

  it('marks a shallow clone that did not fetch the tag unversioned', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    commit(dir, 'two');
    const shallow = mkdtempSync(join(tmpdir(), 'af-build-version-shallow-'));
    try {
      git(shallow, 'clone', '-q', '--depth', '1', pathToFileURL(dir).href, 'clone');
      expect(resolveBuildVersion({ dir: join(shallow, 'clone'), env: {} })).toBe(UNVERSIONED);
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });

  it('marks a directory that is no checkout, or a machine without git, unversioned', () => {
    const plain = mkdtempSync(join(tmpdir(), 'af-build-version-plain-'));
    try {
      // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp folder
      expect(describeCheckout(plain, { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() })).toBeNull();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    expect(describeCheckout(dir, process.env, () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); })).toBeNull();
  });
});

describe('the build stamp', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'af-build-stamp-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('carries the version from the build to the processes that load it', () => {
    const file = join(dir, 'build-version.json');
    writeBuildStamp('0.5.0-1-gabc1234', file);
    expect(readBuildStamp(file)).toBe('0.5.0-1-gabc1234');
  });

  it('reads a build that was never stamped, or a damaged stamp, as unversioned', () => {
    expect(readBuildStamp(join(dir, 'missing.json'))).toBe(UNVERSIONED);
    const file = join(dir, 'build-version.json');
    writeFileSync(file, '{ not json');
    expect(readBuildStamp(file)).toBe(UNVERSIONED);
    writeFileSync(file, JSON.stringify({ version: 'latest' }));
    expect(readBuildStamp(file)).toBe(UNVERSIONED);
    writeFileSync(file, JSON.stringify({ version: 42 }));
    expect(readBuildStamp(file)).toBe(UNVERSIONED);
  });

  it('gives this process one version for as long as it runs', () => {
    expect(normalizeVersion(buildVersion())).toBe(buildVersion());
    expect(buildVersion()).toBe(buildVersion());
  });
});

describe('versionLabel', () => {
  it('names a build without a version instead of showing the placeholder', () => {
    expect(versionLabel('0.4.0')).toBe('0.4.0');
    expect(versionLabel(UNVERSIONED)).toBe('unversioned build');
  });
});

describe('buildMismatchNote', () => {
  it('says nothing when both sides are the same build, or the board did not say', () => {
    expect(buildMismatchNote('0.4.0', '0.4.0')).toBeNull();
    expect(buildMismatchNote(undefined, '0.4.0')).toBeNull();
    expect(buildMismatchNote(null, '0.4.0')).toBeNull();
  });

  it('names both builds when they differ', () => {
    const note = buildMismatchNote('0.4.0', '0.4.0-2-gabc1234');
    expect(note).toContain('0.4.0-2-gabc1234');
    expect(note).toContain('board is 0.4.0');
    expect(buildMismatchNote('0.4.0', UNVERSIONED)).toContain('unversioned build');
  });
});
