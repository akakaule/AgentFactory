import type { Status, Actor } from './types.js';
import { InvalidTransitionError } from './errors.js';

export interface TransitionRule { from: Status; to: Status; by: Actor; }

export const TRANSITIONS: readonly TransitionRule[] = [
  { from: 'backlog',     to: 'queued',      by: 'human' },
  { from: 'queued',      to: 'backlog',     by: 'human' }, // park a queued task ("not now"); person-only, unheld and no open delivery (ops/updateStatus.ts)
  // An agent may queue a backlog task too, e.g. one it was asked to file and start. It does not own
  // the task, so ops/updateStatus.ts applies no execution fence; it requires a reason and refuses
  // whatever the Task Intelligence queue gate does not allow outright (an agent cannot acknowledge).
  // Reopening a cancelled task stays human-only.
  { from: 'backlog',     to: 'queued',      by: 'agent' },
  // a 'pr-review' task is parked straight into review (kind-gated in ops/updateStatus.ts so a
  // 'code' task can never use it to skip implementation)
  { from: 'backlog',     to: 'in_review',   by: 'human' },
  { from: 'queued',      to: 'in_progress', by: 'agent' },
  { from: 'in_progress', to: 'in_review',   by: 'agent' },
  { from: 'in_progress', to: 'blocked',     by: 'agent' },
  { from: 'in_progress', to: 'queued',      by: 'human' }, // release a stranded claim

  { from: 'blocked',     to: 'in_progress', by: 'agent' },
  { from: 'blocked',     to: 'queued',      by: 'human' },
  { from: 'in_review',   to: 'done',        by: 'human' },
  { from: 'in_review',   to: 'queued',      by: 'human' },
  // doc-stage auto-approve: an AI review with no must-fix issue advances the stage and re-queues (ops/approval.ts).
  // Gated out of ops/updateStatus.ts — an agent can never use it as a raw status move.
  { from: 'in_review',   to: 'queued',      by: 'agent' },
  { from: 'done',        to: 'queued',      by: 'human' }, // reopen (e.g. CI failed on the PR); no backward stage moves — reopen keeps implementation
  // pr-review-only straight-to-review edges (kind-gated in ops/updateStatus.ts): rescue a
  // pr-review task wrongly parked in the queue, and reopen a closed review to re-review.
  { from: 'queued',      to: 'in_review',   by: 'human' },
  { from: 'done',        to: 'in_review',   by: 'human' },

  // Delivery verification (migration #18): approving an implementation review with a recognizable
  // git-host origin routes to 'delivering' instead of 'done'; the watcher supervisor closes or
  // bounces it, and the human edges keep the board operable when there is no CI / no watcher.
  { from: 'in_review',   to: 'delivering',  by: 'human' }, // approve (ops/reviewApprove.ts routes here)
  // Task Intelligence auto-approve (core/src/autoApprove.ts, opt-in per workspace): a clean, current
  // review of a low-risk implementation approves itself from ops/addComment.ts. Policy-only — gated
  // out of ops/updateStatus.ts, so an agent can never use it as a raw status move.
  { from: 'in_review',   to: 'delivering',  by: 'agent' },
  { from: 'delivering',  to: 'done',        by: 'agent' }, // watcher: confirmed PR merge
  // Recovery after a delivery bounce. Only delivery reconciliation may use these edges;
  // updateStatus blocks raw agent completion, and core requires a current merged delivery.
  { from: 'queued',      to: 'done',        by: 'agent' },
  { from: 'in_progress', to: 'done',        by: 'agent' },
  { from: 'blocked',     to: 'done',        by: 'agent' },
  { from: 'in_review',   to: 'done',        by: 'agent' },
  { from: 'delivering',  to: 'queued',      by: 'agent' }, // watcher: CI failed / PR closed unmerged
  { from: 'delivering',  to: 'done',        by: 'human' }, // force-complete (no CI configured / watcher down)
  { from: 'delivering',  to: 'queued',      by: 'human' }, // manual pull-back for rework

  // Cancel (migration #29): a human can always drop a task, whatever it is doing. Terminal for
  // agents — ops/updateStatus.ts settles the live execution so a running worker or reviewer is
  // fenced off — and reopenable by a human: to the queue, or (kind-gated) back to review.
  ...(['backlog', 'queued', 'in_progress', 'in_review', 'blocked', 'delivering', 'done'] as const)
    .map((from): TransitionRule => ({ from, to: 'cancelled', by: 'human' })),
  // An agent may drop work that has not begun — in backlog or queued, with no claim ever recorded
  // and no live reservation. ops/updateStatus.ts enforces this for both statuses and requires a reason.
  { from: 'backlog',     to: 'cancelled',   by: 'agent' },
  { from: 'queued',      to: 'cancelled',   by: 'agent' },
  { from: 'cancelled',   to: 'queued',      by: 'human' },
  { from: 'cancelled',   to: 'in_review',   by: 'human' }, // pr-review reopen (kind-gated in updateStatus)
];

export function isValidTransition(from: Status, to: Status, by: Actor): boolean {
  return TRANSITIONS.some(t => t.from === from && t.to === to && t.by === by);
}

export function assertTransition(from: Status, to: Status, by: Actor): void {
  if (!isValidTransition(from, to, by))
    throw new InvalidTransitionError(`${from} -> ${to} not allowed for ${by}`);
}

/** A task's brief (title/spec/acceptance criteria/images) stays editable until an agent claims it. */
export function isBriefEditable(status: Status): boolean {
  return status === 'backlog' || status === 'queued';
}
