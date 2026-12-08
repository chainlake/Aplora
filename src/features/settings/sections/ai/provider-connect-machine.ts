/**
 * Explicit state machine for the provider connect/edit flow
 * (`settings/sections/ai/provider-connect-flow.tsx`).
 *
 * Replaces the `submitting` / `deleting` boolean pair (which allowed the
 * impossible "submitting AND deleting" combination) with one discriminated
 * union. All transitions are pure and total; the component stays a thin
 * driver that dispatches events around its `onSubmit` / `onDelete` promises
 * and surfaces failures through `userFacingError` toasts, as before.
 */

export type ProviderConnectState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'submit-failed'; error: string }
  | { status: 'deleting' }
  | { status: 'delete-failed'; error: string }
  | { status: 'done' };

export type ProviderConnectEvent =
  | { type: 'SUBMIT' }
  | { type: 'SUBMIT_OK' }
  | { type: 'SUBMIT_ERROR'; error: string }
  | { type: 'DELETE' }
  | { type: 'DELETE_OK' }
  | { type: 'DELETE_ERROR'; error: string }
  | { type: 'RESET' };

export const initialProviderConnectState: ProviderConnectState = { status: 'idle' };

export function providerConnectTransition(
  state: ProviderConnectState,
  event: ProviderConnectEvent
): ProviderConnectState {
  switch (event.type) {
    case 'RESET':
      return { status: 'idle' };
    case 'SUBMIT':
      // (Re)submission is allowed from rest and from a previous failure.
      // A delete in flight owns the dialog — submit waits for it.
      if (state.status === 'idle' || state.status === 'submit-failed' || state.status === 'done') {
        return { status: 'submitting' };
      }
      return state;
    case 'SUBMIT_OK':
      if (state.status === 'submitting') return { status: 'done' };
      return state;
    case 'SUBMIT_ERROR':
      if (state.status === 'submitting') {
        return { status: 'submit-failed', error: event.error };
      }
      return state;
    case 'DELETE':
      // Deletes only start from rest; a submit in flight owns the dialog.
      if (state.status === 'idle') return { status: 'deleting' };
      return state;
    case 'DELETE_OK':
      if (state.status === 'deleting') return { status: 'done' };
      return state;
    case 'DELETE_ERROR':
      if (state.status === 'deleting') {
        return { status: 'delete-failed', error: event.error };
      }
      return state;
    default:
      return state;
  }
}

/** Submit button spinner signal. */
export function isProviderSubmitting(state: ProviderConnectState): boolean {
  return state.status === 'submitting';
}

/** Delete button / confirm-dialog spinner signal. */
export function isProviderDeleting(state: ProviderConnectState): boolean {
  return state.status === 'deleting';
}

export function providerConnectError(state: ProviderConnectState): string | null {
  return state.status === 'submit-failed' || state.status === 'delete-failed'
    ? state.error
    : null;
}
