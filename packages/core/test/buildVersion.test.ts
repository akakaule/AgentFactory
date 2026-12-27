import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  UNVERSIONED, BUILD_VERSION_ENV, normalizeVersion, describeCheckout, resolveBuildVersion,
  STAMP_NAME, writeBuildStamp, readBuildStamp, checkoutRoot, compiledDirs, versionLabel, buildMismatchNote, buildVersion,
} from '../src/buildVersion.js';

describe('normalizeVersion', () => {
  it('reads a release tag and what git describes some commits after it', () => {
    expect(normalizeVersion('v0.1.0')).toBe('0.1.0');
    expect(normalizeVersion('v0.1.0-3-gabc1234')).toBe('0.1.0-3-gabc1234');
    expect(normalizeVersion('v12.4.10\n')).toBe('12.4.10');
    expect(normalizeVersion('1.2.3-rc.1')).toBe('1.2.3-rc.1');
  });

  it('keeps the mark of a build from an edited checkout', () => {
    expect(normalizeVersion('v0.1.0-dirty')).toBe('0.1.0-dirty');
    expect(normalizeVersion('v0.1.0-3-g1a2b3c4d5e6f-dirty')).toBe('0.1.0-3-g1a2b3c4d5e6f-dirty');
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
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(UNVERSIONED);
  });

  it('reads the tag on a tagged commit', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe('0.1.0');
  });

  it('tells a build some commits past the tag from the tagged one', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    commit(dir, 'two');
    commit(dir, 'three');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(`0.1.0-2-g${git(dir, 'rev-parse', 'HEAD').slice(0, 12)}`);
  });

  it('names a commit with twelve digits in every clone, whatever length that clone abbreviates to', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    commit(dir, 'two');
    const expected = `0.1.0-1-g${git(dir, 'rev-parse', 'HEAD').slice(0, 12)}`;
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(expected);
    // git lengthens its default with the number of objects a clone holds, and a user can set it:
    // versions are compared as text, so the same commit must read the same everywhere
    git(dir, 'config', 'core.abbrev', '9');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(expected);
    git(dir, 'config', 'core.abbrev', '20');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(expected);
  });

  it('marks a build from a checkout with uncommitted changes to tracked files', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    writeFileSync(join(dir, 'one'), 'edited after the tag');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe('0.1.0-dirty');
    git(dir, 'add', '.'); // staged and not committed is still not the tagged commit
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe('0.1.0-dirty');
    git(dir, 'commit', '-q', '-m', 'two');
    writeFileSync(join(dir, 'one'), 'edited again');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(`0.1.0-1-g${git(dir, 'rev-parse', 'HEAD').slice(0, 12)}-dirty`);
  });

  it('does not mark a checkout whose only changes are files git does not track', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    writeFileSync(join(dir, 'dispatcher.config.json'), '{}');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe('0.1.0');
  });

  it('passes over a nearer tag that is not a release tag', () => {
    git(dir, 'tag', '-a', 'v0.2.0', '-m', 'AgentFactory v0.2.0');
    commit(dir, 'two');
    git(dir, 'tag', 'pr-media');
    expect(resolveBuildVersion({ root: dir, env: {} })).toBe(`0.2.0-1-g${git(dir, 'rev-parse', 'HEAD').slice(0, 12)}`);
  });

  it('passes over a nearer tag that begins like a release tag and is not vX.Y.Z', () => {
    git(dir, 'tag', '-a', 'v0.2.0', '-m', 'AgentFactory v0.2.0');
    commit(dir, 'two');
    const expected = `0.2.0-1-g${git(dir, 'rev-parse', 'HEAD').slice(0, 12)}`;
    for (const tag of ['v0.3.0rc1', 'v0.2.0.1', 'v0.3.0-rc.1', 'v0.3.x']) {
      git(dir, 'tag', '-a', tag, '-m', tag);
      expect(resolveBuildVersion({ root: dir, env: {} }), tag).toBe(expected);
      git(dir, 'tag', '-d', tag);
    }
  });

  it('does not take the version of a repository the source tree merely lies inside', () => {
    git(dir, 'tag', '-a', 'v1.4.2', '-m', 'another project');
    const tree = join(dir, 'vendor', 'agentfactory');
    mkdirSync(join(tree, 'packages', 'core', 'dist'), { recursive: true });
    expect(describeCheckout(tree)).toBeNull();
    expect(resolveBuildVersion({ root: tree, env: {} })).toBe(UNVERSIONED);
  });

  it('does not take the version of a repository the environment points git at', () => {
    const other = mkdtempSync(join(tmpdir(), 'af-build-version-other-'));
    try {
      git(other, 'init', '-q', '-b', 'main');
      commit(other, 'one');
      git(other, 'tag', '-a', 'v7.0.0', '-m', 'another project');
      // as inside a git hook, or a shell that exports them: this checkout has no tag of its own
      const env = { ...process.env, GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other };
      expect(describeCheckout(dir, env)).toBeNull();
      expect(resolveBuildVersion({ root: dir, env })).toBe(UNVERSIONED);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('marks a shallow clone that did not fetch the tag unversioned', () => {
    git(dir, 'tag', '-a', 'v0.1.0', '-m', 'AgentFactory v0.1.0');
    commit(dir, 'two');
    const shallow = mkdtempSync(join(tmpdir(), 'af-build-version-shallow-'));
    try {
      git(shallow, 'clone', '-q', '--depth', '1', pathToFileURL(dir).href, 'clone');
      expect(resolveBuildVersion({ root: join(shallow, 'clone'), env: {} })).toBe(UNVERSIONED);
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });

  it('marks a directory that is no checkout, or a machine without git, unversioned', () => {
    const plain = mkdtempSync(join(tmpdir(), 'af-build-version-plain-'));
    try {
      expect(describeCheckout(plain)).toBeNull();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    expect(describeCheckout(dir, process.env, () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); })).toBeNull();
  });
});

describe('checkoutRoot', () => {
  it('is the checkout this source lies in, three folders above it', () => {
    const root = checkoutRoot();
    expect(root).not.toBeNull();
    expect(JSON.parse(readFileSync(join(root!, 'packages', 'core', 'package.json'), 'utf8')).name).toBe('@agentfactory/core');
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

  it('reads a stamp as unversioned once code was compiled after it was written', () => {
    // a checkout as the build leaves it: the stamp beside core's compiled code, the other packages next to it
    const dist = (...parts: string[]): string => {
      const folder = join(dir, 'packages', ...parts);
      mkdirSync(folder, { recursive: true });
      return folder;
    };
    const at = (file: string, secondsAfterTheStamp: number): void => {
      const when = new Date(Date.UTC(2026, 0, 1, 12, 0, secondsAfterTheStamp));
      if (!existsSync(file)) writeFileSync(file, '');
      utimesSync(file, when, when);
    };
    const core = join(dist('core', 'dist'), 'index.js');
    const nested = join(dist('core', 'dist', 'ops'), 'claim.js');
    const dispatcher = join(dist('dispatcher', 'dist'), 'index.js');
    const board = join(dist('web', 'server', 'dist'), 'index.js');
    const client = join(dist('web', 'client', 'dist', 'assets'), 'app.js');
    const file = join(dir, 'packages', 'core', 'dist', 'build-version.json');
    const compiled = compiledDirs(dir);
    const settle = (): void => { for (const f of [core, nested, dispatcher, board]) at(f, -30); at(client, 60); };

    writeBuildStamp('0.5.0', file);
    settle();
    at(file, 0);
    // the client bundle is built after the stamp and is not compiled code of a process
    expect(readBuildStamp(file, compiled)).toBe('0.5.0');

    // `tsc -b` alone, a package's own build script, a watch: new code and the old stamp
    for (const recompiled of [core, nested, dispatcher, board]) {
      at(recompiled, 5);
      expect(readBuildStamp(file, compiled), recompiled).toBe(UNVERSIONED);
      settle();
      expect(readBuildStamp(file, compiled)).toBe('0.5.0');
    }
  });

  it('knows the compiled code of every package the build compiles', () => {
    const root = checkoutRoot()!;
    const config = (path: string): { references?: { path: string }[]; compilerOptions?: { outDir?: string } } =>
      JSON.parse(readFileSync(join(path, 'tsconfig.json'), 'utf8'));
    const built = (config(root).references ?? []).map((ref) => resolve(root, ref.path, config(resolve(root, ref.path)).compilerOptions!.outDir!));
    expect(built.length).toBeGreaterThan(0);
    const known = compiledDirs(root).map((d) => resolve(d));
    for (const outDir of built) if (existsSync(outDir)) expect(known, outDir).toContain(outDir);
  });

  it('is removed by the first step of a build, so a build that fails is unversioned and not the last one', () => {
    // the step is a plain script, because nothing is compiled yet when a first build starts
    const script = join(checkoutRoot()!, 'packages', 'core', 'scripts', 'clearBuildStamp.mjs');
    const core = join(dir, 'packages', 'core');
    mkdirSync(join(core, 'scripts'), { recursive: true });
    mkdirSync(join(core, 'dist'), { recursive: true });
    copyFileSync(script, join(core, 'scripts', 'clearBuildStamp.mjs'));
    const file = join(core, 'dist', STAMP_NAME);
    writeBuildStamp('0.5.0', file);
    const run = (): string => execFileSync(process.execPath, [join(core, 'scripts', 'clearBuildStamp.mjs')], { encoding: 'utf8' });

    run();
    expect(existsSync(file)).toBe(false);
    expect(readBuildStamp(file)).toBe(UNVERSIONED);
    expect(run).not.toThrow(); // nothing to remove on a first build
  });

  it('is written as soon as the code is compiled, before the client is built', () => {
    const steps = (JSON.parse(readFileSync(join(checkoutRoot()!, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build.split(' && ');
    const at = (part: string): number => steps.findIndex((step) => step.includes(part));
    expect(at('clearBuildStamp.mjs')).toBe(0);
    expect(at('tsc -b')).toBe(1);
    expect(at('stampBuildVersion.js')).toBe(2);
    // a client build that fails must not leave new compiled code without its stamp
    expect(at('build:client')).toBeGreaterThan(at('stampBuildVersion.js'));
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
