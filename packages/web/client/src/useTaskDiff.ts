import { useEffect, useState } from 'react';
import { api } from './api.js';
import { parseUnifiedDiff, type ParsedDiff } from './diff.js';

export interface LoadedDiff {
  branch: string;
  baseRef: string;
  parsed: ParsedDiff;
  commits: number;
  headSha: string | null;
}

export interface TaskDiffState {
  /** Matches task.updatedAt once loaded/errored for that revision; null while loading. */
  updatedAt: string | null;
  loaded: LoadedDiff | null;
  error: string | null;
}

/**
 * Fetches and parses GET /api/tasks/:key/diff once per (taskKey, branchLabel, updatedAt) so
 * ReviewPanel, the Overview Changes summary, and the inline Changes tab share one fetch + parse.
 */
export function useTaskDiff(
  taskKey: string | null,
  branchLabel: string | null,
  updatedAt: string | null,
  enabled = true,
): TaskDiffState {
  const [state, setState] = useState<TaskDiffState>({ updatedAt: null, loaded: null, error: null });

  useEffect(() => {
    if (!enabled || !taskKey || !updatedAt) {
      setState({ updatedAt: null, loaded: null, error: null });
      return;
    }
    if (!branchLabel) {
      setState({ updatedAt, loaded: null, error: 'No branch to show the code from.' });
      return;
    }
    let alive = true;
    setState({ updatedAt: null, loaded: null, error: null });
    api.getDiff(taskKey)
      .then((d) => {
        if (!alive) return;
        setState({
          updatedAt,
          loaded: {
            branch: d.branch,
            baseRef: d.baseRef,
            parsed: parseUnifiedDiff(d.diff),
            commits: d.commits,
            headSha: d.headSha ?? null,
          },
          error: null,
        });
      })
      .catch((e: Error) => {
        if (!alive) return;
        setState({ updatedAt, loaded: null, error: e.message });
      });
    return () => { alive = false; };
  }, [enabled, taskKey, branchLabel, updatedAt]);

  return state;
}
