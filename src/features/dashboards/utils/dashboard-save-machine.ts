/**
 * Explicit state machine for the dashboard edit session
 * (`dashboards/components/dashboard-detail.tsx`).
 *
 * Replaces the lone `isEditing` boolean (which could not distinguish "editing
 * with unsaved changes" from "save in flight" from "save failed") with one
 * discriminated union. All transitions are pure and total: out-of-order
 * events (e.g. a late SAVE_OK after the user discarded) return the state
 * unchanged instead of flipping the UI into a stale mode.
 */

export type DashboardEditState =
  | { status: 'viewing' }
  | { status: 'editing'; dirty: boolean }
  | { status: 'saving'; pendingLayouts: number }
  | { status: 'save-failed'; error: string; pendingLayouts: number };

export type DashboardEditEvent =
  | { type: 'ENTER_EDIT' }
  | { type: 'EXIT_EDIT' }
  | { type: 'LAYOUT_CHANGED'; pendingLayouts: number }
  | { type: 'SAVE_START'; pendingLayouts: number }
  | { type: 'SAVE_OK' }
  | { type: 'SAVE_ERROR'; error: string }
  | { type: 'RETRY_SAVE' }
  | { type: 'DISCARD' };

export const initialDashboardEditState: DashboardEditState = { status: 'viewing' };

export function dashboardEditTransition(
  state: DashboardEditState,
  event: DashboardEditEvent
): DashboardEditState {
  switch (event.type) {
    case 'ENTER_EDIT':
      if (state.status === 'viewing') return { status: 'editing', dirty: false };
      return state;
    case 'EXIT_EDIT':
      // Leaving with a clean draft returns to viewing; a dirty draft or an
      // in-flight save keeps the session (the caller confirms discard).
      if (state.status === 'editing' && !state.dirty) return { status: 'viewing' };
      return state;
    case 'LAYOUT_CHANGED':
      if (state.status === 'editing') {
        return { status: 'editing', dirty: event.pendingLayouts > 0 || state.dirty };
      }
      if (state.status === 'save-failed') {
        return {
          status: 'save-failed',
          error: state.error,
          pendingLayouts: event.pendingLayouts
        };
      }
      return state;
    case 'SAVE_START':
      if (state.status === 'editing' || state.status === 'save-failed') {
        return { status: 'saving', pendingLayouts: event.pendingLayouts };
      }
      return state;
    case 'SAVE_OK':
      if (state.status === 'saving') return { status: 'editing', dirty: false };
      return state;
    case 'SAVE_ERROR':
      if (state.status === 'saving') {
        return {
          status: 'save-failed',
          error: event.error,
          pendingLayouts: state.pendingLayouts
        };
      }
      return state;
    case 'RETRY_SAVE':
      if (state.status === 'save-failed') {
        return { status: 'saving', pendingLayouts: state.pendingLayouts };
      }
      return state;
    case 'DISCARD':
      if (state.status === 'editing' || state.status === 'save-failed') {
        return { status: 'viewing' };
      }
      return state;
    default:
      return state;
  }
}

/** The grid persists drags only while an edit session is active. */
export function isDashboardEditing(state: DashboardEditState): boolean {
  return state.status !== 'viewing';
}

/** Banner/spinner signal for a save in flight. */
export function isDashboardSaving(state: DashboardEditState): boolean {
  return state.status === 'saving';
}

export function dashboardSaveError(state: DashboardEditState): string | null {
  return state.status === 'save-failed' ? state.error : null;
}
