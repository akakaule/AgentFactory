import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useEventStream } from './useEventStream.js';
import type { Workspace } from './types.js';

export function useWorkspaces() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const gen = useRef(0);
  const refetch = useCallback(() => {
    const mine = ++gen.current;
    api.listWorkspaces()
      .then((next) => { if (mine === gen.current) setWorkspaces(next); })
      .catch(() => {});
  }, []);
  useEffect(() => {
    refetch();
    return () => { gen.current += 1; };
  }, [refetch]);
  useEventStream(refetch);
  return { workspaces, refetch };
}
