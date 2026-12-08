'use client';

// One-shot "focus the composer" request, decoupled from React state so it
// survives the composer's remounts.
//
// Why this exists: clicking "New chat" remounts the runtime scope, and the
// composer can mount more than once in quick succession (scope remount +
// a second mount when the runtime settles). A mount-time `focus()` is a
// no-op whenever that mount lands while the input is still `disabled`, and
// nothing reclaims focus afterwards — on Windows/Edge the caret then sits
// on `body` until the user clicks. The request timestamp lets *every*
// composer instance mounted within the window re-claim focus until one of
// them sticks.

/** How long after a request a newly mounted composer may claim focus. */
export const COMPOSER_FOCUS_WINDOW_MS = 4000;

let requestedAt = 0;

/** Ask the next (or currently mounting) composer to take focus. */
export function requestComposerFocus(): void {
  requestedAt = Date.now();
}

/** Age of the pending request in ms (Infinity when none is pending). */
export function composerFocusRequestAge(now: number = Date.now()): number {
  return requestedAt === 0 ? Number.POSITIVE_INFINITY : now - requestedAt;
}

/** Drop the pending request (the composer claimed it, or the user moved on). */
export function clearComposerFocusRequest(): void {
  requestedAt = 0;
}
