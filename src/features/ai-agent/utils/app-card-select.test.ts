import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  APP_RENDER_TOOL_NAMES,
  hasUsableAppSpec,
  isCoveredByInlineApp,
  isLastValidAppCall,
  isSupersededByLaterValidAppCall,
  isUsableAppResult,
  selectTerminalAppSpec
} from './app-card-select.ts';
import type { AgentToolCall } from './types.ts';

const SPEC = {
  kind: 'chart',
  title: 'S',
  source: '<html></html>',
  data: { snapshot: { columns: [], rows: [] } }
};

function call(overrides: Partial<AgentToolCall> = {}): AgentToolCall {
  return { id: 'c1', name: 'render_app', status: 'complete', ...overrides };
}

describe('app-card-select', () => {
  it('tool names cover render_app/patch_app only', () => {
    assert.deepEqual([...APP_RENDER_TOOL_NAMES].toSorted(), ['patch_app', 'render_app']);
  });

  it('isUsableAppResult requires ok:true and a parseable spec', () => {
    assert.equal(isUsableAppResult({ ok: true, spec: SPEC }), true);
    assert.equal(isUsableAppResult({ ok: true, spec: SPEC, error: 'x' }), false);
    assert.equal(isUsableAppResult({ ok: false, error: 'bad' }), false);
    assert.equal(isUsableAppResult({ ok: true, spec: { kind: 'nope' } }), false);
  });

  it('hasUsableAppSpec prefers result over args', () => {
    assert.equal(hasUsableAppSpec({ result: { spec: SPEC } }), true);
    assert.equal(hasUsableAppSpec({ args: { spec: SPEC } }), true);
    assert.equal(
      hasUsableAppSpec({ result: { spec: { kind: 'nope' } }, args: { spec: SPEC } }),
      false
    );
  });

  it('selectTerminalAppSpec: later valid wins, superseded seeds skipped', () => {
    const out = selectTerminalAppSpec([
      { type: 'data', name: 'app', data: { ...SPEC, superseded: true } },
      { type: 'data', name: 'app', data: SPEC },
      {
        type: 'tool-call',
        toolName: 'render_app',
        toolCallId: 'live-1',
        result: { spec: { ...SPEC, title: 'Live' } }
      }
    ]);
    assert.deepEqual(out, { ...SPEC, title: 'Live' });
  });

  it('isLastValidAppCall identifies the last valid call', () => {
    const parts = [
      { type: 'tool-call', toolName: 'render_app', toolCallId: 'a', result: { spec: SPEC } },
      { type: 'tool-call', toolName: 'patch_app', toolCallId: 'b', result: { error: 'bad' } },
      { type: 'tool-call', toolName: 'render_app', toolCallId: 'c', result: { spec: SPEC } }
    ];
    assert.equal(isLastValidAppCall(parts, 'a'), false);
    assert.equal(isLastValidAppCall(parts, 'c'), true);
  });

  it('isSupersededByLaterValidAppCall: failed later calls do not supersede', () => {
    const calls = [call({ id: 'a', result: { ok: true, spec: SPEC } })];
    assert.equal(isSupersededByLaterValidAppCall(calls, 0), false);
    assert.equal(
      isSupersededByLaterValidAppCall(
        [...calls, call({ id: 'b', result: { ok: false, error: 'x' } })],
        0
      ),
      false
    );
    assert.equal(
      isSupersededByLaterValidAppCall(
        [...calls, call({ id: 'b', result: { ok: true, spec: SPEC } })],
        0
      ),
      true
    );
  });

  it('isCoveredByInlineApp suppresses the tool-call card for renderable calls', () => {
    assert.equal(isCoveredByInlineApp(call({ result: { ok: true, spec: SPEC } })), true);
    assert.equal(isCoveredByInlineApp(call({ name: 'run_select_query', result: {} })), false);
  });
});
