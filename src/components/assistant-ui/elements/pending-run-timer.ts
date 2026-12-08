'use client';

// Shared clock for the pending ("Thinking") indicator.
//
// Why a module and not React state: the indicator lives inside the assistant
// message, which the runtime REPLACES (new id) when the response arrives.
// Component state would reset the counter on that remount; a module-level
// stamp keeps the elapsed value continuous.
//
// The stamp MUST be taken at send time and cleared when the run settles —
// leaving a stale value behind made a freshly created chat show "12s" on its
// very first token, because the indicator rendered against the previous
// run's start.

let runStartedAt = 0;

/** Called the moment a request is dispatched (send). */
export function markRunStart(): void {
  runStartedAt = Date.now();
}

/** Called when the run is no longer live. */
export function clearRunStart(): void {
  runStartedAt = 0;
}

/**
 * Milliseconds since the current run started, or `null` when no run is live
 * (the stamp is cleared on settle). Used by the Run activity timer, which
 * needs sub-second precision to render "<1s" before the first full second.
 */
export function runElapsedMs(): number | null {
  return runStartedAt ? Date.now() - runStartedAt : null;
}

/**
 * Whole seconds since the current run started, or `null` when there is no
 * run, or when it has not been going long enough to be worth showing.
 */
export function runElapsedSeconds(minSeconds = 3): number | null {
  if (!runStartedAt) return null;
  const seconds = Math.floor((Date.now() - runStartedAt) / 1000);
  return seconds >= minSeconds ? seconds : null;
}
