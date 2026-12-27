import { useCallback } from 'react';
import { api } from './api.js';
import { usePolledQuery } from './useQuery.js';
import type { AgentSessionView } from './types.js';

/** What useLiveAgents returns until the first answer: nothing is known yet, not "no agents". */
export const NO_ANSWER_YET: AgentSessionView[] = [];

/**
 * Poll the live-agents endpoint while mounted. Heartbeats/milestones deliberately don't
 * bump the SSE version (no board-refetch thrash), so the live surfaces poll instead.
 * Pass active=false to pause (e.g. a closed surface).
 */
export function useLiveAgents(active = true, intervalMs = 2500): AgentSessionView[] {
  const fetcher = useCallback(() => api.listAgents(), []);
  return usePolledQuery<AgentSessionView[]>(fetcher, NO_ANSWER_YET, intervalMs, active).data;
}
