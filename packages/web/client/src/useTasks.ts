import { useCallback } from 'react';
import { api } from './api.js';
import { useEventQuery } from './useQuery.js';
import type { Task } from './types.js';

// Which lists came trimmed (specs cut, fields left out): the data itself says it, not the current setting.
const trimmedLists = new WeakSet<Task[]>();

/** `summary` asks for the trimmed list; `trimmed` says whether the tasks held right now are one. */
export function useTasks(workspace?: string | null, summary = false) {
  const fetcher = useCallback(
    () => api.listTasks({ ...(workspace ? { workspace } : {}), ...(summary ? { summary: true } : {}) })
      .then((rows) => { if (summary) trimmedLists.add(rows); return rows; }),
    [workspace, summary],
  );
  const { data: tasks, error, refetch } = useEventQuery<Task[]>(fetcher, []);
  return { tasks, trimmed: trimmedLists.has(tasks), error, refetch };
}
