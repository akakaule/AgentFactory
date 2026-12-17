import { useCallback } from 'react';
import { api } from './api.js';
import { usePolledQuery } from './useQuery.js';
import type { SupervisorView } from './types.js';

/**
 * Poll the supervisor-health endpoint while mounted. Heartbeats deliberately don't bump the SSE
 * version (no board-refetch thrash), so this polls like useLiveAgents. Pass active=false to pause.
 */
export function useSupervisors(active = true, intervalMs = 5000): SupervisorView[] {
  const fetcher = useCallback(() => api.listSupervisors(), []);
  return usePolledQuery<SupervisorView[]>(fetcher, [], intervalMs, active).data;
}

/** The hosts a dispatcher reports from — the worker-host choices. Poll only while a picker is shown. */
export function useWorkerHosts(active = true): string[] {
  const supervisors = useSupervisors(active);
  return [...new Set(supervisors.filter((s) => s.kind === 'dispatcher' && s.host).map((s) => s.host!))].sort((a, b) => a.localeCompare(b));
}
