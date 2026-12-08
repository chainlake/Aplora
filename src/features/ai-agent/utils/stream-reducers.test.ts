import assert from 'node:assert';
import { describe, it } from 'node:test';

import type { AgentToolCall } from './types.ts';
import {
  completeLatestToolCall,
  completeToolCallById,
  createPendingToolCall,
  extractSemanticLayerFields
} from './stream-reducers.ts';

function pending(id: string, name = 'render_dashboard', step = 1): AgentToolCall {
  return { id, name, args: {}, status: 'pending', step } as AgentToolCall;
}

describe('tool call identity (server ids)', () => {
  it('adopts the server id when provided', () => {
    const call = createPendingToolCall('render_dashboard', {}, 0, 1, 'server-1');
    assert.equal(call.id, 'server-1');
    assert.equal(call.status, 'pending');
  });

  it('falls back to a local id without one', () => {
    const call = createPendingToolCall('render_dashboard', {}, 0, 1);
    assert.match(call.id, /^tool-render_dashboard-/);
  });

  it('completes by server id even when it is not the most recent pending call', () => {
    const calls = [pending('server-old'), pending('server-new')];
    const next = completeToolCallById(calls, 'server-old', 'render_dashboard', 1, {
      summary: 'done',
      result: { ok: true }
    });
    assert.equal(next.find((c) => c.id === 'server-old')?.status, 'complete');
    assert.equal(next.find((c) => c.id === 'server-new')?.status, 'pending');
  });

  it('falls back to the legacy matcher for unknown ids', () => {
    const calls = [pending('local-1')];
    const next = completeToolCallById(calls, 'unknown-id', 'render_dashboard', 1, {
      summary: 'done'
    });
    // Legacy path completes the most recent pending match.
    assert.equal(next.find((c) => c.id === 'local-1')?.status, 'complete');
    // And the plain legacy entry point is unchanged.
    const direct = completeLatestToolCall([pending('local-2')], 'render_dashboard', 1, {});
    assert.equal(direct.find((c) => c.id === 'local-2')?.status, 'complete');
  });

  it('does not touch completed calls with a colliding id', () => {
    const done = { ...pending('server-1'), status: 'complete' as const };
    const calls = [done, pending('local-2')];
    const next = completeToolCallById(calls, 'server-1', 'render_dashboard', 1, {});
    // No pending match by id, legacy fallback completes the pending one.
    assert.equal(next.filter((c) => c.status === 'complete').length, 2);
  });
});

describe('semantic layer fields', () => {
  it('extracts relationshipId from a define_relationship result', () => {
    const fields = extractSemanticLayerFields('define_relationship', {
      relationship: { id: 'rel-1' }
    });
    assert.equal(fields.relationshipId, 'rel-1');
  });
});
