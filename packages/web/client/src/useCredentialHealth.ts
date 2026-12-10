import { useCallback } from 'react';
import { api } from './api.js';
import { usePolledQuery } from './useQuery.js';
import type { CredentialHealthView } from './types.js';

/**
 * Poll the recorded git-credential health (outside the SSE version, like supervisor heartbeats).
 * `check` probes one workspace now and refreshes the list.
 */
export function useCredentialHealth(intervalMs = 30_000): { health: CredentialHealthView[]; check: (workspace: string) => Promise<void> } {
  const fetcher = useCallback(() => api.getCredentialHealth(), []);
  const { data: health, refresh } = usePolledQuery<CredentialHealthView[]>(fetcher, [], intervalMs, true);
  const check = useCallback(async (workspace: string) => {
    await api.checkCredential(workspace);
    await refresh();
  }, [refresh]);
  return { health, check };
}
