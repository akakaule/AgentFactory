import type { Core } from '../../../server/types.js';

/** Publish a review the way the reviewer does: reserve its own run, post from it, then settle it. */
export function publishReview(core: Pick<Core, 'getTask' | 'reserveExecution' | 'addComment' | 'settleRetry'>, key: string, body: string): void {
  const run = core.reserveExecution(key, { operation: `reviewer:${core.getTask(key).stage}`, maxAttempts: 5, startImmediately: true })!;
  core.addComment(key, { actor: 'agent', body, executionId: run.id });
  core.settleRetry(run.id, { state: 'succeeded' });
}
