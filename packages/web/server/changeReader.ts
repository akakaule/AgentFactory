import { changeAreas, GitTimeoutError, NotFoundError, type ChangeAreas, type TaskDetail } from '@agentfactory/core';
import { BoundedTtlCache } from './originCache.js';

const BUDGET_MS = 10_000; // for everything, a fetch included: the browser gives up after 20 seconds
const AT_ONCE = 2;
const MAX_DIFF_CHARS = 8_000_000;

const unknown = (why: string): ChangeAreas => ({ areas: [], files: [], fileCount: 0, size: 0, undetermined: [why] });

/**
 * What the submitted commits of a task touch. Bounded: a few reads at a time, each with one deadline
 * that also counts the wait, and requests for the same change share one read. Never throws: a change that
 * could not be read is a fact for the person who decides.
 */
export function createChangeReader(readDiff: (task: TaskDetail, deadline: number) => Promise<string>, budgetMs = BUDGET_MS) {
  const finished = new BoundedTtlCache<string, ChangeAreas>(10 * 60_000, 100); // small results; a failed read is not kept
  const running = new Map<string, Promise<ChangeAreas>>();
  const waiting: Array<() => void> = [];
  let active = 0;

  async function read(task: TaskDetail, key: string, deadline: number): Promise<ChangeAreas> {
    if (active < AT_ONCE) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve)); // is handed the place of one that ended
    try {
      if (Date.now() >= deadline) throw new GitTimeoutError('no time left');
      const diff = await readDiff(task, deadline);
      if (diff.length > MAX_DIFF_CHARS) return unknown('the change is too large to read');
      const areas = changeAreas(diff);
      finished.set(key, areas);
      return areas;
    } catch (err) {
      return unknown(err instanceof GitTimeoutError ? 'git took too long to read the change'
        : err instanceof NotFoundError ? 'the commits of the change were not found' : 'git could not read the change');
    } finally {
      running.delete(key);
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  }

  return async (task: TaskDetail): Promise<ChangeAreas> => {
    const { baseSha, headSha } = task.submission ?? {};
    if (!baseSha || !headSha) return unknown('the submission does not say which commits it is made of');
    const key = JSON.stringify([task.repoPath, baseSha, headSha]);
    const kept = finished.get(key);
    if (kept.hit) return kept.value;
    const work = running.get(key) ?? read(task, key, Date.now() + budgetMs);
    running.set(key, work);
    return work;
  };
}
