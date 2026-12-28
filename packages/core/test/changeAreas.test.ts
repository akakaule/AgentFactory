import { describe, it, expect } from 'vitest';
import { changeAreas, type AreaKind } from '../src/changeAreas.js';

/** One file's part of a unified diff, as `git diff` writes it. */
const file = (path: string, body: string[], from = path, at = 40) =>
  [`diff --git a/${from} b/${path}`, 'index 111..222 100644', `--- a/${from}`, `+++ b/${path}`, `@@ -${at},3 +${at},4 @@ function x() {`, ...body, ''].join('\n');
const kinds = (diff: string): AreaKind[] => changeAreas(diff).areas.map((a) => a.kind);

describe('changeAreas', () => {
  it.each<[string, string, string[], AreaKind[]]>([
    ['a plain change', 'src/list.ts', ['-const a = 1;', '+const a = 2;'], []],
    ['a file in a migrations folder', 'db/migrations/0004.cs', ['+x'], ['database']],
    ['an SQL file', 'db/seed.sql', ['+SELECT 1;'], ['database']],
    ['a new column in code', 'src/store.ts', ['+  ALTER TABLE task ADD COLUMN host TEXT;'], ['database']],
    ['a sign-in file', 'src/userLogin.ts', ['+x'], ['security']],
    ['a credential file, plural', 'src/credentials.ts', ['+x'], ['security']],
    ['AI tokens', 'src/tokenUsage.ts', ['+x'], []],
    ['an agent session', 'src/agentSession.ts', ['+x'], []],
    ['a sign-in session', 'src/userSession.ts', ['+x'], ['security']],
    ['a word that only contains one', 'src/author.ts', ['+x'], []],
    ['a workflow', '.github/workflows/ci.yml', ['+x: 1'], ['security']],
    ['a new writing route', 'src/routes.ts', ["+  r.post('/:key/go', (c) => go(c));"], ['security']],
    ['another program', 'src/run.ts', ["+import { spawn } from 'node:child_process';"], ['security']],
    ['a guard taken away', 'src/routes.ts', ["-  r.get('/x', rejectService, (c) => x(c));", "+  r.get('/x', (c) => x(c));"], ['safeguard']],
    ['a condition taken away', 'src/store.ts', ["-  db.prepare('SELECT * FROM t WHERE id = ?');", "+  db.prepare('SELECT * FROM t');"], ['safeguard']],
    ['deleted rows', 'src/store.ts', ["+  db.exec('DELETE FROM task WHERE id = 1');"], ['deletes_data']],
    ['a guard that was edited', 'src/a.ts', ['-  assertOwner(task);', '+  assertOwner(task, user);'], ['safeguard_changed']],
    ['a condition that was edited', 'src/a.ts', ["-  get('x WHERE a = 1 AND b = 2');", "+  get('x WHERE a = 1');"], ['safeguard_changed']],
    ['a guard replaced by another one', 'src/a.ts', ['-  assertOwner(task);', '+  assertOpen(task);'], ['safeguard']],
    ['two guards made one', 'src/a.ts', ['-  assertOwner(a);', '-  assertOwner(b);', '+  assertOwner(c);'], ['safeguard', 'safeguard_changed']],
    ['one of two guards in a line gone', 'src/a.ts', ['-  if (canEdit(a)) assertOwner(b);', '+  assertOwner(b);'], ['safeguard']],
    ['one guard gone while the other is only indented', 'src/a.ts', ['-  assertOwner(task);', '-  assertOwner(project);', '+    assertOwner(project);'], ['safeguard']],
    ['deleted files', 'src/clean.ts', ['+  unlinkSync(path);'], ['deletes_data']],
    ['a word that ends like a delete', 'src/ask.ts', ['+  confirm(question);'], []],
    ['a comment about a delete', 'src/store.ts', ['+  // never DELETE FROM task here'], []],
  ])('%s', (_what, path, body, expected) => {
    expect(kinds(file(path, body))).toEqual(expected);
  });

  it('calls a guard stronger when the same place deletes or updates', () => {
    const area = (lines: string[]) => changeAreas(file('src/store.ts', lines)).areas.find((a) => a.kind === 'safeguard')!;
    expect(area(["-  db.exec('DELETE FROM task WHERE id = 1');", "+  db.exec('DELETE FROM task');"]).strong).toBe(true);
    expect(area(["-  assertOwner(task);"]).strong).toBe(false);
  });

  it('does not count a guard that only moved, also into another file', () => {
    expect(kinds(file('src/a.ts', ['-  assertOwner(task);']) + file('src/b.ts', ['+    assertOwner(task);']))).toEqual([]);
    expect(kinds(file('src/a.ts', ['-  assertOwner(task);', '-  assertOwner(task);', '+    assertOwner(task);']))).toEqual(['safeguard']);
  });

  it('knows an edited guard only within its own place in the file', () => {
    const far = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +0,0 @@\n-  assertOwner(a);\n@@ -90,0 +89 @@\n+  assertOwner(b);\n';
    expect(kinds(far)).toEqual(['safeguard']);
  });

  it('counts an added line once: what moved here from another place is no edit of a guard that went', () => {
    const edited = file('src/a.ts', ['-  assertOwner(a);', '+  assertOwner(b);']);
    expect(kinds(edited)).toEqual(['safeguard_changed']);
    expect(kinds(edited + file('src/b.ts', ['-  assertOwner(b);']))).toEqual(['safeguard']);
  });

  it('reads two megabytes of edited conditions quickly', () => {
    const row = (sign: string, n: number) => `${sign}SELECT * FROM t WHERE column_${n} = ${sign === '+' ? 'one' : 'two'} AND padding = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxx'`;
    const lines = Array.from({ length: 24_000 }, (_, n) => n);
    const diff = file('src/a.sql', [...lines.map((n) => row('-', n)), ...lines.map((n) => row('+', n))]);
    expect(diff.length).toBeGreaterThan(2_000_000);
    const started = performance.now();
    expect(changeAreas(diff).areas.find((a) => a.kind === 'safeguard_changed')!.count).toBe(24_000);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('a guard cannot have moved into a document or a test', () => {
    for (const path of ['docs/guide.md', 'src/a.test.ts'])
      expect(kinds(file('src/a.ts', ['-  assertOwner(task);']) + file(path, ['+  assertOwner(task);']))).toEqual(['safeguard']);
  });

  it('judges a renamed file by both paths', () => {
    const rename = (from: string, to: string, body = '') => `diff --git a/${from} b/${to}\nsimilarity index 90%\nrename from ${from}\nrename to ${to}\n${body}`;
    expect(changeAreas(rename('.github/workflows/ci.yml', 'ci.yml')).areas).toMatchObject([{ kind: 'security', places: [{ path: '.github/workflows/ci.yml → ci.yml' }] }]);
    const comment = rename('.github/workflows/ci.yml', 'ci.yml', '--- a/.github/workflows/ci.yml\n+++ b/ci.yml\n@@ -1 +1 @@\n-# old\n+# new\n');
    expect(kinds(comment)).toEqual(['security']);
    const toDocument = rename('src/a.sql', 'docs/a.md', '--- a/src/a.sql\n+++ b/docs/a.md\n@@ -1 +1 @@\n-  x WHERE a = 1\n+DROP TABLE x\n');
    expect(kinds(toDocument)).toEqual(['safeguard', 'database']); // the condition went, the example is only text
    const fromDocument = rename('docs/a.md', 'src/a.ts', '--- a/docs/a.md\n+++ b/src/a.ts\n@@ -1 +1 @@\n-  x WHERE a = 1\n+  unlinkSync(x);\n');
    expect(kinds(fromDocument)).toEqual(['deletes_data']);
    const hunk = '--- a/x\n+++ b/y\n@@ -1 +1 @@\n-  assertOwner(task);\n+  x();\n';
    expect(kinds(rename('src/a.ts', 'test/a.ts', hunk.replace('a/x', 'a/src/a.ts').replace('b/y', 'b/test/a.ts')))).toEqual(['safeguard']);
    expect(kinds(rename('test/a.ts', 'test/b.ts', hunk.replace('a/x', 'a/test/a.ts').replace('b/y', 'b/test/b.ts')))).toEqual([]);
  });

  it('gives no area for tests and documents, but lists them', () => {
    const r = changeAreas(file('packages/x/test/login.test.ts', ["+db.exec('DELETE FROM task');"]) + file('docs/password.md', ['+DROP TABLE x']));
    expect(r.areas).toEqual([]);
    expect(r.files.map((f) => f.path)).toEqual(['packages/x/test/login.test.ts', 'docs/password.md']);
    expect(r.size).toBe(1); // the document counts, the test does not
  });

  it('leaves generated files out of the size, not out of the areas', () => {
    const r = changeAreas(
      file('package-lock.json', ['+a', '+b']) + file('db/migrations/Init.Designer.cs', ['+a'])
      + file('src/model.ts', ['+// This file was generated by a tool', '+x'], 'src/model.ts', 1) + file('src/hand.ts', ['-a', '+b']));
    expect(r.files.map((f) => f.generated)).toEqual([true, true, true, false]);
    expect(r.size).toBe(2);
    expect(r.areas.map((a) => a.kind)).toEqual(['database']);
  });

  it('reads renames, deleted files, spaces and content that looks like a header', () => {
    const renamed = 'diff --git a/src/old.ts b/src/newLogin.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to src/newLogin.ts\n';
    const gone = 'diff --git a/src/my file.ts b/src/my file.ts\ndeleted file mode 100644\nindex 1..0\n--- a/src/my file.ts\t\n+++ /dev/null\n@@ -1 +0,0 @@\n--- a/not a header\n';
    const r = changeAreas(renamed + gone);
    expect(r.files).toMatchObject([{ path: 'src/newLogin.ts', added: 0, removed: 0 }, { path: 'src/my file.ts', added: 0, removed: 1 }]);
    expect(r.areas).toMatchObject([{ kind: 'security', places: [{ path: 'src/old.ts → src/newLogin.ts' }] }]);
    expect(r.undetermined).toEqual([]);
  });

  it('says what it could not determine', () => {
    const binary = (p: string) => `diff --git a/${p} b/${p}\nindex 1..2 100644\nBinary files a/${p} and b/${p} differ\n`;
    expect(changeAreas(binary('app/logo.png')).undetermined).toEqual([]);
    expect(changeAreas(binary('app/tool.exe')).undetermined).toEqual(['app/tool.exe']);
    expect(changeAreas(file('src/thing.zig', ['+x'])).undetermined).toEqual(['src/thing.zig']);
    expect(changeAreas(file('Dockerfile', ['+x']) + file('.gitignore', ['+x'])).undetermined).toEqual([]);
    expect(changeAreas('something that is no diff').undetermined).toEqual(['the diff']);
    expect(changeAreas('')).toEqual({ areas: [], files: [], fileCount: 0, size: 0, undetermined: [] });
  });

  it('keeps the result small and stays fast on hostile input', () => {
    const many = changeAreas(Array.from({ length: 500 }, (_, i) => file(`src/f${i}.ts`, [`+  unlinkSync('${'x'.repeat(500)}');`])).join(''));
    expect(many).toMatchObject({ fileCount: 500, size: 500, areas: [{ kind: 'deletes_data', count: 500 }] });
    expect(JSON.stringify(many).length).toBeLessThan(40_000);
    const started = Date.now();
    changeAreas(file('src/a.ts', [`+${'Remove-Item '.repeat(200_000)}`, `-${'assertA '.repeat(200_000)}`, `+${'CREATE '.repeat(200_000)}`, `+${' '.repeat(2_000_000)}x`]));
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
