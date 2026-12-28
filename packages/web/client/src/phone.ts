import { useSyncExternalStore } from 'react';
import type { Task } from './types.js';

const query = () => window.matchMedia?.('(max-width: 768px)'); // the same limit as styles/mobile.css
export const isPhone = () => query()?.matches ?? false;
const subscribe = (changed: () => void) => {
  const q = query();
  q?.addEventListener('change', changed);
  return () => q?.removeEventListener('change', changed);
};
export const usePhone = () => useSyncExternalStore(subscribe, isPhone);

/** A task that a phone opens as a decision (ReviewStack) and not as the full panel. */
export const isDecision = (t: Pick<Task, 'status' | 'kind' | 'stage'>) => t.status === 'in_review' && t.kind === 'code' && t.stage === 'implementation';
