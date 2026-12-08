import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  initialProviderConnectState,
  isProviderDeleting,
  isProviderSubmitting,
  providerConnectError,
  providerConnectTransition,
  type ProviderConnectState
} from './provider-connect-machine.ts';

describe('providerConnectTransition: submit cycle', () => {
  it('submits from idle and completes', () => {
    const submitting = providerConnectTransition(initialProviderConnectState, {
      type: 'SUBMIT'
    });
    assert.deepEqual(submitting, { status: 'submitting' });
    assert.equal(isProviderSubmitting(submitting), true);
    assert.equal(isProviderDeleting(submitting), false);
    assert.deepEqual(providerConnectTransition(submitting, { type: 'SUBMIT_OK' }), {
      status: 'done'
    });
  });

  it('records submit failures and allows resubmission', () => {
    const submitting: ProviderConnectState = { status: 'submitting' };
    const failed = providerConnectTransition(submitting, {
      type: 'SUBMIT_ERROR',
      error: 'auth failed'
    });
    assert.deepEqual(failed, { status: 'submit-failed', error: 'auth failed' });
    assert.equal(providerConnectError(failed), 'auth failed');
    assert.deepEqual(providerConnectTransition(failed, { type: 'SUBMIT' }), {
      status: 'submitting'
    });
  });

  it('ignores stale submit completions outside submitting', () => {
    assert.deepEqual(
      providerConnectTransition(initialProviderConnectState, { type: 'SUBMIT_OK' }),
      initialProviderConnectState
    );
    assert.deepEqual(
      providerConnectTransition(initialProviderConnectState, {
        type: 'SUBMIT_ERROR',
        error: 'late'
      }),
      initialProviderConnectState
    );
  });
});

describe('providerConnectTransition: delete cycle', () => {
  it('deletes from idle and completes', () => {
    const deleting = providerConnectTransition(initialProviderConnectState, {
      type: 'DELETE'
    });
    assert.deepEqual(deleting, { status: 'deleting' });
    assert.equal(isProviderDeleting(deleting), true);
    assert.deepEqual(providerConnectTransition(deleting, { type: 'DELETE_OK' }), {
      status: 'done'
    });
  });

  it('records delete failures and resets', () => {
    const deleting: ProviderConnectState = { status: 'deleting' };
    const failed = providerConnectTransition(deleting, {
      type: 'DELETE_ERROR',
      error: 'in use'
    });
    assert.deepEqual(failed, { status: 'delete-failed', error: 'in use' });
    assert.equal(providerConnectError(failed), 'in use');
    assert.deepEqual(providerConnectTransition(failed, { type: 'RESET' }), { status: 'idle' });
  });
});

describe('providerConnectTransition: mutual exclusion', () => {
  it('never submits while deleting or deletes while submitting', () => {
    const submitting: ProviderConnectState = { status: 'submitting' };
    assert.deepEqual(providerConnectTransition(submitting, { type: 'DELETE' }), submitting);
    const deleting: ProviderConnectState = { status: 'deleting' };
    assert.deepEqual(providerConnectTransition(deleting, { type: 'SUBMIT' }), deleting);
    const failed: ProviderConnectState = { status: 'delete-failed', error: 'x' };
    // A failed delete owns the dialog until RESET — submit waits.
    assert.deepEqual(providerConnectTransition(failed, { type: 'SUBMIT' }), failed);
  });
});
