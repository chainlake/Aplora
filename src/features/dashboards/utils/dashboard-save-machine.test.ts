import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  dashboardEditTransition,
  dashboardSaveError,
  initialDashboardEditState,
  isDashboardEditing,
  isDashboardSaving,
  type DashboardEditState
} from './dashboard-save-machine.ts';

describe('dashboardEditTransition: edit session', () => {
  it('enters and exits a clean edit session', () => {
    const editing = dashboardEditTransition(initialDashboardEditState, { type: 'ENTER_EDIT' });
    assert.deepEqual(editing, { status: 'editing', dirty: false });
    assert.equal(isDashboardEditing(editing), true);
    assert.equal(isDashboardSaving(editing), false);
    assert.deepEqual(dashboardEditTransition(editing, { type: 'EXIT_EDIT' }), {
      status: 'viewing'
    });
  });

  it('keeps a dirty session on EXIT_EDIT until DISCARD', () => {
    const editing: DashboardEditState = { status: 'editing', dirty: false };
    const dirty = dashboardEditTransition(editing, {
      type: 'LAYOUT_CHANGED',
      pendingLayouts: 3
    });
    assert.deepEqual(dirty, { status: 'editing', dirty: true });
    assert.deepEqual(dashboardEditTransition(dirty, { type: 'EXIT_EDIT' }), dirty);
    assert.deepEqual(dashboardEditTransition(dirty, { type: 'DISCARD' }), {
      status: 'viewing'
    });
  });

  it('tracks layout changes while a save failed', () => {
    const failed: DashboardEditState = {
      status: 'save-failed',
      error: 'offline',
      pendingLayouts: 1
    };
    const next = dashboardEditTransition(failed, { type: 'LAYOUT_CHANGED', pendingLayouts: 2 });
    assert.deepEqual(next, { status: 'save-failed', error: 'offline', pendingLayouts: 2 });
    assert.equal(dashboardSaveError(next), 'offline');
  });
});

describe('dashboardEditTransition: save cycle', () => {
  it('saves and returns to a clean editing session', () => {
    const editing: DashboardEditState = { status: 'editing', dirty: true };
    const saving = dashboardEditTransition(editing, { type: 'SAVE_START', pendingLayouts: 2 });
    assert.deepEqual(saving, { status: 'saving', pendingLayouts: 2 });
    assert.equal(isDashboardSaving(saving), true);
    assert.deepEqual(dashboardEditTransition(saving, { type: 'SAVE_OK' }), {
      status: 'editing',
      dirty: false
    });
  });

  it('records save failures and retries with the pending layouts', () => {
    const saving: DashboardEditState = { status: 'saving', pendingLayouts: 2 };
    const failed = dashboardEditTransition(saving, { type: 'SAVE_ERROR', error: '403' });
    assert.deepEqual(failed, { status: 'save-failed', error: '403', pendingLayouts: 2 });
    assert.deepEqual(dashboardEditTransition(failed, { type: 'RETRY_SAVE' }), saving);
  });

  it('ignores stale completions after discard', () => {
    // A late SAVE_OK landing after DISCARD must not resurrect the session.
    const saving: DashboardEditState = { status: 'saving', pendingLayouts: 1 };
    assert.deepEqual(dashboardEditTransition(saving, { type: 'SAVE_OK' }), {
      status: 'editing',
      dirty: false
    });
    const idle = dashboardEditTransition(
      { status: 'editing', dirty: false },
      { type: 'DISCARD' }
    );
    assert.deepEqual(dashboardEditTransition(idle, { type: 'SAVE_OK' }), idle);
    assert.deepEqual(dashboardEditTransition(idle, { type: 'SAVE_ERROR', error: 'x' }), idle);
  });
});
