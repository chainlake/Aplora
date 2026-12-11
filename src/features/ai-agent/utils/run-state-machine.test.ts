import assert from 'node:assert';
import { describe, it } from 'node:test';

import type { AgentStreamDelta } from './api.ts';
import type { AgentMessage } from './types.ts';
import {
  applyThinkingSummary,
  appendThinkingText,
  attachmentStatusToast,
  completeThinkingStep,
  foldStreamDelta,
  initialRunState,
  isRunActive,
  isRunLoading,
  markThinkingInterrupted,
  runError,
  runTransition,
  type RunState
} from './run-state-machine.ts';

function assistantMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    createdAt: new Date().toISOString(),
    ...overrides
  } as AgentMessage;
}

function delta(overrides: Partial<AgentStreamDelta>): AgentStreamDelta {
  return { type: 'text-delta', ...overrides } as AgentStreamDelta;
}

describe('runTransition: history loading', () => {
  it('starts loading from idle and resolves to idle', () => {
    const loading = runTransition(initialRunState, { type: 'LOAD_START', threadId: 't-1' });
    assert.deepEqual(loading, { status: 'loading-history', threadId: 't-1' });
    assert.equal(isRunLoading(loading), true);
    assert.equal(isRunActive(loading), false);
    assert.deepEqual(runTransition(loading, { type: 'LOAD_SUCCESS' }), { status: 'idle' });
  });

  it('records load errors with the thread attached', () => {
    const loading: RunState = { status: 'loading-history', threadId: 't-1' };
    const failed = runTransition(loading, { type: 'LOAD_ERROR', error: 'gone' });
    assert.deepEqual(failed, { status: 'failed', threadId: 't-1', error: 'gone' });
    assert.equal(runError(failed), 'gone');
    assert.equal(isRunActive(failed), false);
  });

  it('ignores LOAD_START while streaming (the driver guards with streamingThreadRef)', () => {
    const streaming: RunState = { status: 'streaming', threadId: 't-1' };
    assert.deepEqual(runTransition(streaming, { type: 'LOAD_START', threadId: 't-2' }), streaming);
  });

  it('ignores LOAD_SUCCESS outside loading', () => {
    assert.deepEqual(runTransition(initialRunState, { type: 'LOAD_SUCCESS' }), initialRunState);
  });
});

describe('runTransition: streaming lifecycle', () => {
  it('prepares a send before the thread exists, then streams', () => {
    const preparing = runTransition(initialRunState, { type: 'PREPARE' });
    assert.deepEqual(preparing, { status: 'preparing' });
    assert.equal(isRunActive(preparing), true);
    // Preparing supersedes into streaming once the thread is ensured.
    assert.deepEqual(runTransition(preparing, { type: 'STREAM_START', threadId: 't-1' }), {
      status: 'streaming',
      threadId: 't-1'
    });
    // Creation failure surfaces without a thread.
    assert.deepEqual(runTransition(preparing, { type: 'STREAM_ERROR', error: 'denied' }), {
      status: 'failed',
      threadId: null,
      error: 'denied'
    });
    assert.deepEqual(runTransition(preparing, { type: 'STREAM_ABORT' }), {
      status: 'cancelled',
      threadId: null
    });
  });

  it('streams from idle, loading failure, or cancelled — never nested', () => {
    const started = runTransition(initialRunState, { type: 'STREAM_START', threadId: 't-1' });
    assert.deepEqual(started, { status: 'streaming', threadId: 't-1' });
    assert.equal(isRunActive(started), true);
    // A second STREAM_START while streaming is a no-op (driver serializes sends).
    assert.deepEqual(runTransition(started, { type: 'STREAM_START', threadId: 't-2' }), started);
    assert.deepEqual(runTransition(started, { type: 'STREAM_DONE' }), { status: 'idle' });
  });

  it('restarts after failure or cancel', () => {
    const failed: RunState = { status: 'failed', threadId: 't-1', error: 'boom' };
    assert.deepEqual(runTransition(failed, { type: 'STREAM_START', threadId: 't-1' }), {
      status: 'streaming',
      threadId: 't-1'
    });
    const cancelled: RunState = { status: 'cancelled', threadId: 't-1' };
    assert.deepEqual(runTransition(cancelled, { type: 'STREAM_START', threadId: 't-1' }), {
      status: 'streaming',
      threadId: 't-1'
    });
  });

  it('aborts a stream into cancelled, keeping the thread', () => {
    const streaming: RunState = { status: 'streaming', threadId: 't-9' };
    assert.deepEqual(runTransition(streaming, { type: 'STREAM_ABORT' }), {
      status: 'cancelled',
      threadId: 't-9'
    });
    // Aborting at rest is a no-op.
    assert.deepEqual(runTransition(initialRunState, { type: 'STREAM_ABORT' }), initialRunState);
  });

  it('fails a stream with the surfaced error', () => {
    const streaming: RunState = { status: 'streaming', threadId: 't-1' };
    const failed = runTransition(streaming, { type: 'STREAM_ERROR', error: 'Request failed.' });
    assert.deepEqual(failed, {
      status: 'failed',
      threadId: 't-1',
      error: 'Request failed.'
    });
    assert.equal(runError(failed), 'Request failed.');
    // Stale errors outside a stream are ignored.
    assert.deepEqual(
      runTransition(initialRunState, { type: 'STREAM_ERROR', error: 'late' }),
      initialRunState
    );
  });

  it('RESET returns to idle from anywhere', () => {
    const states: RunState[] = [
      { status: 'preparing' },
      { status: 'loading-history', threadId: 't' },
      { status: 'streaming', threadId: 't' },
      { status: 'awaiting-approval', threadId: 't', toolId: 'tool-1' },
      { status: 'failed', threadId: 't', error: 'x' },
      { status: 'cancelled', threadId: null }
    ];
    for (const state of states) {
      assert.deepEqual(runTransition(state, { type: 'RESET' }), { status: 'idle' });
    }
  });
});

describe('runTransition: awaiting-approval', () => {
  it('pauses a stream for approval and resumes or cancels on resolve', () => {
    const streaming: RunState = { status: 'streaming', threadId: 't-1' };
    const waiting = runTransition(streaming, {
      type: 'APPROVAL_REQUESTED',
      toolId: 'tool-7',
      toolName: 'run_select_query'
    });
    assert.deepEqual(waiting, {
      status: 'awaiting-approval',
      threadId: 't-1',
      toolId: 'tool-7',
      toolName: 'run_select_query'
    });
    assert.equal(isRunActive(waiting), true);
    assert.deepEqual(runTransition(waiting, { type: 'APPROVAL_RESOLVED', approved: true }), {
      status: 'streaming',
      threadId: 't-1'
    });
    assert.deepEqual(runTransition(waiting, { type: 'APPROVAL_RESOLVED', approved: false }), {
      status: 'cancelled',
      threadId: 't-1'
    });
  });

  it('approval requests outside streaming are ignored', () => {
    assert.deepEqual(
      runTransition(initialRunState, { type: 'APPROVAL_REQUESTED', toolId: 'tool-1' }),
      initialRunState
    );
  });

  it('a waiting run still settles via done/error/abort', () => {
    const waiting: RunState = { status: 'awaiting-approval', threadId: 't', toolId: 'tool-1' };
    assert.deepEqual(runTransition(waiting, { type: 'STREAM_DONE' }), { status: 'idle' });
    assert.deepEqual(runTransition(waiting, { type: 'STREAM_ABORT' }), {
      status: 'cancelled',
      threadId: 't'
    });
  });
});

describe('attachmentStatusToast', () => {
  it('toasts attachment/vision notes, stays silent on progress ticks', () => {
    assert.deepEqual(
      attachmentStatusToast({ type: 'status', status: 'Attachment needs a vision-capable model' }),
      { level: 'warning', text: 'Attachment needs a vision-capable model' }
    );
    assert.deepEqual(
      attachmentStatusToast({ type: 'status', status: 'Reading attached file(s)' }),
      {
        level: 'info',
        text: 'Reading attached file(s)'
      }
    );
    assert.equal(attachmentStatusToast({ type: 'status', status: 'Working…' }), null);
    assert.equal(attachmentStatusToast({ type: 'text-delta', status: 'attached?' }), null);
  });
});

describe('thinking helpers', () => {
  it('appends to the streaming step and completes it', () => {
    const list = appendThinkingText(undefined, 1, 'hello');
    assert.equal(list.length, 1);
    const continued = appendThinkingText(list, 1, ' world');
    assert.equal(continued.length, 1);
    assert.equal(continued[0].text, 'hello world');
    const done = completeThinkingStep(continued, 1);
    assert.equal(done[0].status, 'done');
  });

  it('applies a late summary only when it changes something', () => {
    const list = completeThinkingStep(appendThinkingText(undefined, 2, 'work'), 2);
    assert.equal(applyThinkingSummary(list, 2, '  '), list);
    const updated = applyThinkingSummary(list, 2, 'Planned the query');
    assert.equal(updated?.[0].summary, 'Planned the query');
    assert.equal(applyThinkingSummary(updated, 2, 'Planned the query'), updated);
    assert.equal(applyThinkingSummary(updated, 9, 'Other'), updated);
  });

  it('interrupts only streaming steps', () => {
    const list = appendThinkingText(completeThinkingStep(undefined, 1), 1, 'more');
    const interrupted = markThinkingInterrupted(list);
    assert.equal(interrupted[0].status, 'interrupted');
  });
});

describe('foldStreamDelta', () => {
  it('accumulates text and clears pending', () => {
    const start = assistantMessage({ pending: true } as Partial<AgentMessage>);
    const { message, effects } = foldStreamDelta(start, delta({ text: 'hi' }));
    assert.equal(message.content, 'hi');
    assert.equal(message.pending, false);
    assert.deepEqual(effects, []);
  });

  it('folds thinking deltas without effects', () => {
    const thinking = foldStreamDelta(
      assistantMessage(),
      delta({ type: 'thinking-delta', text: 'hmm', step: 1 })
    );
    assert.equal(thinking.message.thinking?.length, 1);
    const done = foldStreamDelta(thinking.message, delta({ type: 'thinking-done', step: 1 }));
    assert.equal(done.message.thinking?.[0].status, 'done');
  });

  it('creates then completes tool calls, flagging model writers', () => {
    const called = foldStreamDelta(
      assistantMessage(),
      delta({ type: 'tool-call', tool: 'define_model', args: {}, step: 1, toolCallId: 'server-1' })
    );
    assert.equal(called.message.toolCalls?.length, 1);
    assert.equal(called.message.toolCalls?.[0].id, 'server-1');
    const completed = foldStreamDelta(
      called.message,
      delta({
        type: 'tool-complete',
        tool: 'define_model',
        step: 1,
        toolCallId: 'server-1',
        result: { model: { id: 'm-1' } }
      })
    );
    assert.equal(completed.message.toolCalls?.[0].status, 'complete');
    assert.deepEqual(completed.effects, [{ type: 'invalidate-models' }]);
  });

  it('emits effects for toasts, usage, workspace items and stream errors', () => {
    const status = foldStreamDelta(
      assistantMessage(),
      delta({ type: 'status', status: 'Attachment skipped: exceeds 10 MB' })
    );
    assert.equal(status.effects.length, 1);
    assert.equal(status.effects[0].type, 'toast');

    const usage = foldStreamDelta(assistantMessage(), delta({ type: 'usage' }));
    assert.deepEqual(usage.effects, [{ type: 'invalidate-usage' }]);

    const item = foldStreamDelta(
      assistantMessage(),
      delta({ type: 'workspace_item_added', itemType: 'dashboard', refId: 'd-1' })
    );
    assert.deepEqual(item.effects, [
      { type: 'workspace-item', itemType: 'dashboard', refId: 'd-1' }
    ]);

    const failed = foldStreamDelta(
      assistantMessage({ content: '' }),
      delta({ type: 'error', error: 'Request failed.' })
    );
    assert.equal(failed.message.error, true);
    assert.deepEqual(failed.effects, [{ type: 'stream-error', error: 'Request failed.' }]);
  });

  it('ignores unknown/terminal deltas', () => {
    const before = assistantMessage({ content: 'keep' });
    const { message, effects } = foldStreamDelta(before, delta({ type: 'done' }));
    assert.equal(message.content, 'keep');
    assert.deepEqual(effects, []);
  });
});
