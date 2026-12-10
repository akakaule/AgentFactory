import { useCallback } from 'react';
import { api } from './api.js';
import { useEventQuery } from './useQuery.js';
import type { Workspace } from './types.js';

export function useWorkspaces() {
  const fetcher = useCallback(() => api.listWorkspaces(), []);
  const { data: workspaces, refetch } = useEventQuery<Workspace[]>(fetcher, []);
  return { workspaces, refetch };
}
