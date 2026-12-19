import { useCallback } from 'react';
import { api } from './api.js';
import { usePolledQuery } from './useQuery.js';

/** What a build that was given no version reports (core's UNVERSIONED). */
const UNVERSIONED = '0.0.0';

/** A version as people read it: the placeholder of an unversioned build is named, not shown. */
export function versionLabel(version: string): string {
  return version === UNVERSIONED ? 'unversioned build' : version;
}

/**
 * The version of the build the board runs, or null until it has answered. Asked again once a
 * minute, so a tab left open across a board upgrade shows the new build without a reload. A board
 * that cannot answer (one from before it reported its build) leaves it null.
 */
export function useBuildVersion(intervalMs = 60_000): string | null {
  const fetcher = useCallback(() => api.getBuild().then((b) => (typeof b?.version === 'string' ? b.version : null)), []);
  return usePolledQuery<string | null>(fetcher, null, intervalMs).data;
}
