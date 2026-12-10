import { useCallback } from 'react';
import { api } from './api.js';
import { usePolledQuery } from './useQuery.js';
import type { TelemetryEvent } from './types.js';

/**
 * Poll the live OTel telemetry feed while mounted. The feed is an ephemeral server-side ring
 * (not part of the SSE version signal), so — like the live-agents surfaces — it polls.
 * Pass active=false to pause (e.g. when the view isn't shown).
 */
export function useTelemetry(active = true, intervalMs = 3000, limit = 200): TelemetryEvent[] {
  const fetcher = useCallback(() => api.listTelemetry({ limit }), [limit]);
  return usePolledQuery<TelemetryEvent[]>(fetcher, [], intervalMs, active).data;
}
