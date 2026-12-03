import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useEventStream } from './useEventStream.js';
import type { Task } from './types.js';

export function useTasks(workspace?: string | null) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const gen = useRef(0);
  const refetch = useCallback(() => {
    const mine = ++gen.current;
    api.listTasks(workspace ? { workspace } : {})
      .then((next) => { if (mine === gen.current) setTasks(next); })
      .catch(() => {});
  }, [workspace]);
  useEffect(() => {
    refetch();
    return () => { gen.current += 1; };
  }, [refetch]);
  useEventStream(refetch);
  return { tasks, refetch };
}
