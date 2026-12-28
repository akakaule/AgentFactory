import { describe, it, expect } from 'vitest';
import { GitTimeoutError, NotFoundError, type TaskDetail } from '@agentfactory/core';
import { createChangeReader } from '../../server/changeReader.js';

const DIFF = 'diff --git a/a.sql b/a.sql\n--- a/a.sql\n+++ b/a.sql\n@@ -1 +1 @@\n+x\n';
const task = (head: string, base: string | null = 'b'.repeat(40)) =>
  ({ repoPath: 'C:/clones/widgets', submission: { id: 1, headSha: head.repeat(40), baseSha: base } }) as unknown as TaskDetail;
const settle = () => new Promise((r) => setTimeout(r, 5));

/** A git whose answers the test gives by hand. */
function slowGit() {
  const open: Array<(diff: string) => void> = [];
  return { open, calls: 0, read(_t: TaskDetail, _deadline: number) { this.calls++; return new Promise<string>((r) => { open.push(r); }); } };
}

describe('reading what a change touches', () => {
  it('reads two at a time, and shares the same change', async () => {
    const git = slowGit();
    const read = createChangeReader((t, d) => git.read(t, d));
    const all = [read(task('1')), read(task('2')), read(task('3')), read(task('1'))];
    await settle();
    expect(git.calls).toBe(2);
    git.open[0]!(DIFF);
    await settle();
    expect(git.calls).toBe(3);
    git.open[1]!(DIFF); git.open[2]!('');
    const [a, , c, same] = await Promise.all(all);
    expect(a!.areas).toMatchObject([{ kind: 'database' }]);
    expect(c!.areas).toEqual([]);
    expect(same).toEqual(a);
    expect(git.calls).toBe(3);
    expect(await read(task('1'))).toEqual(a);
    expect(git.calls).toBe(3); // what was read is kept
  });

  it('never starts one whose time ran out while it waited', async () => {
    const git = slowGit();
    const read = createChangeReader((t, d) => git.read(t, d), 30);
    const all = [read(task('1')), read(task('2')), read(task('3'))];
    await new Promise((r) => setTimeout(r, 60));
    git.open[0]!(DIFF); git.open[1]!(DIFF);
    expect((await all[2])!.undetermined).toEqual(['git took too long to read the change']);
    expect(git.calls).toBe(2);
  });

  it('says why nothing is known, does not repeat what git said, and tries again next time', async () => {
    let fail: Error = new GitTimeoutError('git diff at C:/secret/path');
    const read = createChangeReader(async () => { throw fail; });
    expect(await read(task('1'))).toEqual({ areas: [], files: [], fileCount: 0, size: 0, undetermined: ['git took too long to read the change'] });
    fail = new NotFoundError('commit 1111111');
    expect((await read(task('1'))).undetermined).toEqual(['the commits of the change were not found']);
    fail = new Error('fatal: C:/secret/path');
    expect((await read(task('1'))).undetermined).toEqual(['git could not read the change']);
    expect((await read(task('1', null))).undetermined).toEqual(['the submission does not say which commits it is made of']);
    expect((await createChangeReader(async () => 'x'.repeat(8_000_001))(task('1'))).undetermined).toEqual(['the change is too large to read']);
  });
});
