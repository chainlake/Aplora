import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRunActivityPlan,
  formatRunDuration,
  formatRunElapsed,
  needsAttention,
  type RunActivityPart
} from './run-activity-plan.ts';

const reasoning = (text = 'thinking'): RunActivityPart => ({ type: 'reasoning', text });
const text = (value: string): RunActivityPart => ({ type: 'text', text: value });
const tool = (
  name = 'run_select_query',
  extra: Partial<RunActivityPart> = {}
): RunActivityPart => ({
  type: 'tool-call',
  toolName: name,
  ...extra
});

const kinds = (plan: ReturnType<typeof buildRunActivityPlan>) =>
  plan.entries.map((entry) => `${entry.kind}:${entry.index}`);

describe('run activity plan', () => {
  it('folds commentary and tools, keeps the answer outside', () => {
    const plan = buildRunActivityPlan([
      reasoning('Looking at the schema'),
      text('Let me check the table first'),
      tool(),
      reasoning('Validating'),
      text('Now building the board'),
      tool('render_dashboard'),
      tool('run_query'),
      text('Final answer')
    ]);
    // Dashboard call is excluded (terminal card); everything before the last
    // tool call is commentary/tool; the trailing text is the answer.
    assert.deepEqual(kinds(plan), [
      'commentary:0',
      'commentary:1',
      'tool:2',
      'commentary:3',
      'commentary:4',
      'tool:6'
    ]);
    assert.deepEqual(plan.visible, [7]);
    assert.deepEqual(plan.attention, []);
  });

  it('answer covers every text part after the last tool call', () => {
    const plan = buildRunActivityPlan([
      reasoning(),
      text('commentary'),
      tool(),
      text('answer part 1'),
      text('answer part 2')
    ]);
    assert.deepEqual(plan.visible, [3, 4]);
    assert.deepEqual(kinds(plan), ['commentary:0', 'commentary:1', 'tool:2']);
  });

  it('no tools: the last non-empty text part is the answer', () => {
    const plan = buildRunActivityPlan([reasoning(), text('first'), text('last'), text('   ')]);
    assert.deepEqual(plan.visible, [2]);
    assert.deepEqual(kinds(plan), ['commentary:0', 'commentary:1']);
  });

  it('failed and approval-gated tools stay outside the disclosure', () => {
    const plan = buildRunActivityPlan([
      tool('run_query', { isError: true }),
      tool('render_dashboard', { status: { type: 'requires-action' } }),
      tool('patch_dashboard'),
      tool('run_query', { status: { type: 'incomplete' } }),
      tool('render_dashboard'),
      text('done')
    ]);
    assert.deepEqual(plan.attention, [0, 2, 3]);
    // Dashboard calls never become rows, valid or not.
    assert.deepEqual(kinds(plan), []);
    assert.deepEqual(plan.visible, [5]);
  });

  it('chart data parts are visible; dashboard data parts are not', () => {
    const plan = buildRunActivityPlan([
      { type: 'data', name: 'chart' },
      { type: 'data', name: 'dashboard' },
      text('answer')
    ]);
    assert.deepEqual(plan.visible, [0, 2]);
    assert.deepEqual(kinds(plan), []);
  });

  it('skips empty reasoning rows but keeps summary-only ones', () => {
    const plan = buildRunActivityPlan([
      { type: 'reasoning', text: '' },
      { type: 'reasoning', text: '', unstable_summary: 'Planning the query' },
      text('answer')
    ]);
    assert.deepEqual(kinds(plan), ['commentary:1']);
  });

  it('needsAttention covers errors, approvals and confirm cards', () => {
    assert.equal(needsAttention(tool()), false);
    assert.equal(needsAttention(tool('run_query', { isError: true })), true);
    assert.equal(needsAttention(tool('x', { status: { type: 'requires-action' } })), true);
    assert.equal(needsAttention(tool('patch_dashboard')), true);
  });

  it('formats run durations', () => {
    assert.equal(formatRunDuration(0), null);
    assert.equal(formatRunDuration(Number.NaN), null);
    assert.equal(formatRunDuration(8_400), '8s');
    assert.equal(formatRunDuration(133_000), '2m 13s');
    assert.equal(formatRunDuration(120_000), '2m');
    assert.equal(formatRunDuration(3_840_000), '1h 04m');
  });

  it('formats live elapsed as "<1s" then whole seconds', () => {
    assert.equal(formatRunElapsed(0), '<1s');
    assert.equal(formatRunElapsed(999), '<1s');
    assert.equal(formatRunElapsed(1_000), '1s');
    assert.equal(formatRunElapsed(2_400), '2s');
    assert.equal(formatRunElapsed(61_000), '1m 01s');
    assert.equal(formatRunElapsed(-1), null);
    assert.equal(formatRunElapsed(Number.NaN), null);
  });

  it('groups consecutive same-family tool rows, leaves singletons flat', () => {
    const plan = buildRunActivityPlan([
      tool('run_select_query'),
      tool('run_query'),
      text('commentary'),
      tool('query_file'),
      tool('run_select_query')
    ]);
    // entries stay flat (renderer folds them); groups reference positions.
    assert.deepEqual(kinds(plan), [
      'tool:0',
      'tool:1',
      'commentary:2',
      'tool:3',
      'tool:4'
    ]);
    assert.deepEqual(plan.groups, [{ family: 'query', entries: [0, 1] }]);
  });

  it('breaks groups on family change and commentary', () => {
    const plan = buildRunActivityPlan([
      tool('query_file'),
      tool('run_select_query'),
      tool('run_query'),
      tool('query_file'),
      tool('query_file')
    ]);
    assert.deepEqual(plan.groups, [
      { family: 'query', entries: [1, 2] },
      { family: 'read', entries: [3, 4] }
    ]);
  });

  it('never groups attention members or dashboard calls', () => {
    const plan = buildRunActivityPlan([
      tool('run_select_query'),
      tool('run_select_query', { isError: true }),
      tool('run_query'),
      tool('render_dashboard'),
      tool('run_select_query')
    ]);
    // isError goes to attention (not entries); the dashboard call is
    // excluded; both remaining runs are singletons.
    assert.deepEqual(plan.groups, []);
    assert.deepEqual(plan.attention, [1]);
  });

  it('ignores unknown tool names for grouping', () => {
    const plan = buildRunActivityPlan([tool('some_custom_tool'), tool('some_custom_tool')]);
    assert.deepEqual(plan.groups, []);
  });
});
