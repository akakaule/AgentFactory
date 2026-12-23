import { useCallback, useRef } from 'react';
import { api } from './api.js';
import { useEventQuery } from './useQuery.js';
import type { Task } from './types.js';

/** The tasks as the board shows them: texts cut short, fields only the drawer needs left out. */
export function useTasks(workspace?: string | null) {
  const fetcher = useCallback(() => api.listTasks({ ...(workspace ? { workspace } : {}), summary: true }), [workspace]);
  const { data: tasks, refetch } = useEventQuery<Task[]>(fetcher, []);
  return { tasks, refetch };
}

/** The tasks with their full texts, which a search needs. Fetched only while `active`; null until they are here. */
export function useFullTasks(active: boolean) {
  const fetcher = useCallback(() => (active ? api.listTasks() : Promise.resolve(null)), [active]);
  const { data: tasks, error, refetch } = useEventQuery<Task[] | null>(fetcher, null, { resetOnChange: true });
  // stable: a callback kept from before the search must not run the inactive fetcher and clear the list
  const latest = useRef(refetch);
  latest.current = refetch;
  return { tasks, error, refetch: useCallback(() => latest.current(), []) };
}
