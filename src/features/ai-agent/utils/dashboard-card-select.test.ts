import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  dashboardDslFromToolCall,
  hasUsableDashboardDsl,
  isCoveredByInlineDsl,
  isLastValidDashboardCall,
  isSupersededByLaterValidCall,
  isUsableDashboardResult,
  selectDashboardCardCall,
  selectTerminalDashboardDsl
} from './dashboard-card-select.ts';
import type { AgentToolCall } from './types.ts';

const call = (overrides: Partial<AgentToolCall>): AgentToolCall =>
  ({
    id: 'c',
    name: 'render_dashboard',
    status: 'complete',
    ...overrides
  }) as AgentToolCall;

const validDsl = { version: '1', title: 'T', sections: [] };

const dashboardDataPart = (data: unknown) => ({ type: 'data', name: 'dashboard', data });

const liveTool = (toolCallId: string, name = 'render_dashboard', dsl: unknown = validDsl) => ({
  type: 'tool-call',
  toolName: name,
  toolCallId,
  result: { dsl }
});

describe('dashboard card selection (one card per call, failures hidden)', () => {
  it('failed + successful calls select the successful one', () => {
    const selected = selectDashboardCardCall([
      call({ id: 'fail', result: { error: 'bad dsl' } }),
      call({ id: 'ok', result: { title: 'Good', charts: 2, dsl: validDsl } })
    ]);
    assert.strictEqual(selected?.id, 'ok');
  });

  it('all-failed or running-only rounds select nothing', () => {
    assert.strictEqual(
      selectDashboardCardCall([call({ id: 'f', result: { error: 'x' } })]),
      undefined
    );
    assert.strictEqual(
      selectDashboardCardCall([call({ id: 'r', status: 'running', result: undefined, args: {} })]),
      undefined
    );
    assert.strictEqual(selectDashboardCardCall([]), undefined);
    assert.strictEqual(selectDashboardCardCall(undefined), undefined);
  });

  it('non-dashboard tools are ignored; latest valid wins', () => {
    const selected = selectDashboardCardCall([
      call({ id: 'q', name: 'run_select_query', result: { rows: [] } }),
      call({ id: 'old', result: { title: 'Old', charts: 1, dsl: validDsl } }),
      call({ id: 'new', result: { title: 'New', charts: 2, dsl: validDsl } })
    ]);
    assert.strictEqual(selected?.id, 'new');
  });

  it('compose_dashboard has no inline coverage; render with parseable dsl does', () => {
    assert.strictEqual(
      isCoveredByInlineDsl(call({ name: 'compose_dashboard', result: { title: 'Old' } })),
      false
    );
    assert.strictEqual(
      isCoveredByInlineDsl(call({ result: { title: 'B', charts: 1, dsl: validDsl } })),
      true
    );
    assert.strictEqual(isCoveredByInlineDsl(call({ result: { title: 'B', charts: 1 } })), false);
  });

  it('superseded: only a later VALID render supersedes', () => {
    const good = (id: string) =>
      call({ id, name: 'render_dashboard', result: { title: 'T', dsl: validDsl } });
    const bad = (id: string) =>
      call({ id, name: 'render_dashboard', result: { error: 'bad dsl' } });
    // success then fixed re-render: first is superseded, second is current
    assert.strictEqual(isSupersededByLaterValidCall([good('a'), good('b')], 0), true);
    assert.strictEqual(isSupersededByLaterValidCall([good('a'), good('b')], 1), false);
    // failed retry does NOT supersede the earlier good board
    assert.strictEqual(isSupersededByLaterValidCall([good('a'), bad('b')], 0), false);
    // failed first call never renders and does not block the fix
    assert.strictEqual(isSupersededByLaterValidCall([bad('a'), good('b')], 1), false);
    assert.strictEqual(selectDashboardCardCall([bad('a'), good('b')])?.id, 'b');
  });

  it('isUsableDashboardResult rejects errors and non-objects', () => {
    assert.strictEqual(isUsableDashboardResult({ error: 'x' }), false);
    assert.strictEqual(isUsableDashboardResult(null), false);
    assert.strictEqual(isUsableDashboardResult('x'), false);
    assert.strictEqual(isUsableDashboardResult({ title: 'B' }), true);
  });

  it('live tool parts: result wins, args are the fallback, garbage never parses', () => {
    assert.deepStrictEqual(
      dashboardDslFromToolCall({ result: { dsl: validDsl }, argsText: '{"dsl":{"other":1}}' }),
      validDsl
    );
    assert.deepStrictEqual(
      dashboardDslFromToolCall({ argsText: JSON.stringify({ dsl: validDsl }) }),
      validDsl
    );
    assert.deepStrictEqual(
      dashboardDslFromToolCall({ argsText: JSON.stringify({ dslJson: JSON.stringify(validDsl) }) }),
      validDsl
    );
    assert.strictEqual(
      dashboardDslFromToolCall({ argsText: JSON.stringify({ dslJson: 'not-json' }) }),
      undefined
    );
    assert.strictEqual(dashboardDslFromToolCall({ argsText: 'not-json' }), undefined);
    assert.strictEqual(dashboardDslFromToolCall({}), undefined);
    assert.strictEqual(hasUsableDashboardDsl({ result: { dsl: validDsl } }), true);
    assert.strictEqual(hasUsableDashboardDsl({ result: { error: 'boom' } }), false);
    assert.strictEqual(hasUsableDashboardDsl({ argsText: '{}' }), false);
  });

  it('live superseded rule: only the last valid dashboard call renders', () => {
    const parts = [liveTool('a'), liveTool('b')];
    assert.strictEqual(isLastValidDashboardCall(parts, 'a'), false);
    assert.strictEqual(isLastValidDashboardCall(parts, 'b'), true);
    // A failed later call (no parseable dsl) does not steal the card.
    assert.strictEqual(
      isLastValidDashboardCall(
        [liveTool('a'), liveTool('b', 'render_dashboard', { error: 'x' })],
        'a'
      ),
      true
    );
    // Non-dashboard tools never count.
    assert.strictEqual(
      isLastValidDashboardCall(
        [liveTool('a'), { type: 'tool-call', toolName: 'run_query', toolCallId: 'q', result: {} }],
        'a'
      ),
      true
    );
  });

  it('terminal card: latest valid dashboard wins, running/error/superseded ignored', () => {
    const tool = (id: string, dsl: unknown = validDsl) => liveTool(id, 'render_dashboard', dsl);

    // Live tool result is the source (no persisted round needed).
    assert.deepStrictEqual(selectTerminalDashboardDsl([tool('a')]), validDsl);
    // Later valid render replaces the earlier one.
    const second = { version: '1', title: 'Second', sections: [] };
    assert.deepStrictEqual(selectTerminalDashboardDsl([tool('a'), tool('b', second)]), second);
    // Seeded data parts participate, superseded ones never do.
    assert.deepStrictEqual(
      selectTerminalDashboardDsl([
        dashboardDataPart(validDsl),
        dashboardDataPart({ ...second, superseded: true })
      ]),
      validDsl
    );
    // Running call (args only, no result) and failed call render nothing.
    assert.strictEqual(
      selectTerminalDashboardDsl([
        {
          type: 'tool-call',
          toolName: 'render_dashboard',
          toolCallId: 'r',
          argsText: JSON.stringify({ dsl: validDsl })
        }
      ]),
      undefined
    );
    assert.strictEqual(selectTerminalDashboardDsl([tool('f', { error: 'bad' })]), undefined);
    assert.strictEqual(selectTerminalDashboardDsl([]), undefined);
  });
});
