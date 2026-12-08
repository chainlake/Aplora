// Unit tests for the per-session aggregation-pattern counter. The tracker
// is the trigger condition that nudges the agent to call `define_metric`
// after observing the same (table, aggregation, expression) tuple more
// than once in a session. Per Batch 5 §2.1 we use a simple exact-match
// counter, not a semantic similarity judgment.

import { describe, expect, test, beforeEach } from 'bun:test';

import {
  extractPatternFingerprint,
  MetricPatternTracker,
  __resetMetricPatternTrackerForTesting
} from './metric-pattern-tracker';

describe('extractPatternFingerprint', () => {
  test('captures sum over a column from a table', () => {
    expect(extractPatternFingerprint('SELECT SUM(amount) FROM default.analytics.orders')).toEqual({
      table: 'default.analytics.orders',
      aggregation: 'sum',
      expression: 'amount'
    });
  });

  test('lowercases the aggregation regardless of input casing', () => {
    expect(extractPatternFingerprint('select sum(amount) from default.analytics.orders')?.aggregation).toBe('sum');
    expect(extractPatternFingerprint('SELECT Sum(amount) FROM default.analytics.orders')?.aggregation).toBe('sum');
  });

  test('strips quoting and backticks from the table reference', () => {
    expect(extractPatternFingerprint('SELECT COUNT(*) FROM `default`.`analytics`.`orders`')?.table).toBe('default.analytics.orders');
    expect(extractPatternFingerprint('SELECT COUNT(*) FROM "default"."analytics"."orders"')?.table).toBe('default.analytics.orders');
  });

  test('normalizes count(*) to expression="*"', () => {
    expect(extractPatternFingerprint('SELECT COUNT(*) FROM db.tbl')).toEqual({
      table: 'db.tbl',
      aggregation: 'count',
      expression: '*'
    });
  });

  test('handles count_distinct and count(distinct x) the same way', () => {
    const a = extractPatternFingerprint('SELECT COUNT(DISTINCT user_id) FROM db.tbl');
    const b = extractPatternFingerprint('SELECT COUNT_DISTINCT(user_id) FROM db.tbl');
    expect(a).toEqual(b);
    expect(a?.aggregation).toBe('count_distinct');
    expect(a?.expression).toBe('user_id');
  });

  test('returns null for non-aggregation queries (the spec only triggers on aggregations)', () => {
    expect(extractPatternFingerprint('SELECT * FROM db.tbl')).toBeNull();
    expect(extractPatternFingerprint('SELECT name FROM db.tbl')).toBeNull();
    expect(extractPatternFingerprint('WITH x AS (SELECT 1) SELECT * FROM x')).toBeNull();
  });

  test('returns null on empty / unparseable input', () => {
    expect(extractPatternFingerprint('')).toBeNull();
    expect(extractPatternFingerprint('   ')).toBeNull();
  });
});

describe('MetricPatternTracker', () => {
  let tracker: MetricPatternTracker;

  beforeEach(() => {
    tracker = new MetricPatternTracker();
    __resetMetricPatternTrackerForTesting();
  });

  test('first call records a count of 1; repeated() does not include it', () => {
    const result = tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    expect(result?.count).toBe(1);
    expect(tracker.repeated('s1')).toEqual([]);
    expect(tracker.hint('s1')).toBeNull();
  });

  test('second call with the same shape crosses the threshold and appears in repeated()', () => {
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    const second = tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    expect(second?.count).toBe(2);
    const repeated = tracker.repeated('s1');
    expect(repeated).toHaveLength(1);
    expect(repeated[0]).toEqual({ table: 'db.tbl', aggregation: 'sum', expression: 'amount', count: 2 });
  });

  test('normalizes across quoting/casing variants into one count bucket', () => {
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s1', 'select sum(amount) from db.tbl');
    const repeated = tracker.repeated('s1');
    expect(repeated).toHaveLength(1);
    expect(repeated[0].count).toBe(2);
  });

  test('does not collide two distinct patterns (different table, expression, or aggregation)', () => {
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s1', 'SELECT SUM(amount) FROM db.other');
    expect(tracker.repeated('s1')).toEqual([]);
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    expect(tracker.repeated('s1')).toEqual([{ table: 'db.tbl', aggregation: 'sum', expression: 'amount', count: 2 }]);
  });

  test('isolates counts by session id', () => {
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    expect(tracker.repeated('s1')).toEqual([]);
    expect(tracker.repeated('s2')).toEqual([]);
    tracker.record('s2', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s2', 'SELECT SUM(amount) FROM db.tbl');
    expect(tracker.repeated('s1')).toEqual([]);
    expect(tracker.repeated('s2')).toHaveLength(1);
  });

  test('hint() includes all patterns at the threshold and a clear instruction line', () => {
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s1', 'SELECT COUNT(*) FROM db.events');
    const hint = tracker.hint('s1');
    expect(hint).toContain('Repeated aggregation patterns');
    expect(hint).toContain('sum(amount) over db.tbl');
    expect(hint).toContain('seen 2×');
    // count(*) only saw 1 → not yet at the threshold.
    expect(hint).not.toContain('count(*)');
  });

  test('reset(sessionId) clears only the named session; reset() clears all', () => {
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.record('s2', 'SELECT SUM(amount) FROM db.tbl');
    tracker.reset('s1');
    expect(tracker.repeated('s1')).toEqual([]);
    tracker.record('s1', 'SELECT SUM(amount) FROM db.tbl');
    tracker.reset();
    expect(tracker.repeated('s1')).toEqual([]);
    expect(tracker.repeated('s2')).toEqual([]);
  });

  test('returns null on record when SQL is not an aggregation', () => {
    expect(tracker.record('s1', 'SELECT * FROM db.tbl')).toBeNull();
    expect(tracker.repeated('s1')).toEqual([]);
  });
});
