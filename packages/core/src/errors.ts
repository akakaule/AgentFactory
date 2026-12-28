import type { ReviewCard } from './reviewCards.js';

export class NotFoundError extends Error { name = 'NotFoundError'; }
export class InvalidTransitionError extends Error { name = 'InvalidTransitionError'; }
export class ValidationError extends Error { name = 'ValidationError'; }

export type RefusalCode = 'newer_submission' | 'branch_moved' | 'cards_changed' | 'not_in_review';
/** A decision on a review that does not fit what is there now. The code is for a client that reacts
 *  to it; with `cards_changed` come the present cards. */
export class ReviewRefusedError extends InvalidTransitionError {
  constructor(message: string, readonly code: RefusalCode, readonly cards: ReviewCard[] | null = null) { super(message); }
}
