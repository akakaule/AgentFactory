import { useCallback } from 'react';
import { api } from './api.js';
import { useEventQuery } from './useQuery.js';
import type { Task } from './types.js';

export function useTasks(workspace?: string | null, summary = false) {
  const fetcher = useCallback(
    () => api.listTasks({ ...(workspace ? { workspace } : {}), ...(summary ? { summary: true } : {}) }),
    [workspace, summary],
  );
  const { data: tasks, refetch } = useEventQuery<Task[]>(fetcher, []);
  return { tasks, refetch };
}
