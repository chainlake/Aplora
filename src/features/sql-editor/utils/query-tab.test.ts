import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { isBlankQueryTab, planQueryTab, uniqueTabTitle, type QueryTabLike } from './query-tab.ts';

function tab(overrides: Partial<QueryTabLike> & { id: string }): QueryTabLike {
  return {
    kind: 'query',
    title: 'SQL query',
    query: '',
    savedQueryId: null,
    connectionId: null,
    result: { columns: [] },
    ...overrides
  };
}

describe('isBlankQueryTab', () => {
  it('accepts only empty unsaved query tabs without results', () => {
    assert.equal(isBlankQueryTab(tab({ id: 'a' })), true);
    assert.equal(isBlankQueryTab(tab({ id: 'a', query: 'SELECT 1' })), false);
    assert.equal(isBlankQueryTab(tab({ id: 'a', query: '   ' })), true);
    assert.equal(isBlankQueryTab(tab({ id: 'a', savedQueryId: 's1' })), false);
    assert.equal(isBlankQueryTab(tab({ id: 'a', result: { columns: [{ name: 'x' }] } })), false);
    assert.equal(isBlankQueryTab(tab({ id: 'a', kind: 'table_info' })), false);
    assert.equal(isBlankQueryTab(undefined), false);
  });
});

describe('uniqueTabTitle', () => {
  it('numbers duplicates without colliding case-insensitively', () => {
    assert.equal(uniqueTabTitle([], 'orders'), 'orders');
    assert.equal(uniqueTabTitle([tab({ id: 'a', title: 'orders' })], 'orders'), 'orders (2)');
    assert.equal(
      uniqueTabTitle(
        [tab({ id: 'a', title: 'Orders' }), tab({ id: 'b', title: 'orders (2)' })],
        'orders'
      ),
      'orders (3)'
    );
  });
});

describe('planQueryTab', () => {
  const starter = {
    title: 'orders',
    query: 'SELECT * FROM analytics.orders LIMIT 100',
    connectionId: 'c1'
  };

  it('reuses a blank active tab and never yields a second blank', () => {
    const tabs = [tab({ id: 'a' }), tab({ id: 'b', query: 'SELECT 1' })];
    const planned = planQueryTab(tabs, 'a', starter);
    assert.equal(planned.action, 'reuse');
    assert.equal(planned.title, 'orders');
    assert.equal(planned.query, starter.query);
    assert.equal(planned.connectionId, 'c1');
  });

  it('creates a new tab when the active tab has content', () => {
    const tabs = [tab({ id: 'a', query: 'SELECT 1' })];
    const planned = planQueryTab(tabs, 'a', starter);
    assert.equal(planned.action, 'create');
  });

  it('creates a new tab when the active tab is not a query tab', () => {
    const tabs = [tab({ id: 'a', kind: 'home' })];
    assert.equal(planQueryTab(tabs, 'a', starter).action, 'create');
  });

  it('rapid double new-query never strands a blank tab', () => {
    // First click reuses the blank tab; the second click sees content and creates exactly one.
    let tabs = [tab({ id: 'a' })];
    const first = planQueryTab(tabs, 'a', starter);
    assert.equal(first.action, 'reuse');
    tabs = [
      { ...tabs[0]!, title: first.title, query: first.query, connectionId: first.connectionId }
    ];
    const second = planQueryTab(tabs, 'a', starter);
    assert.equal(second.action, 'create');
    assert.equal(second.title, 'orders (2)');
  });
});
