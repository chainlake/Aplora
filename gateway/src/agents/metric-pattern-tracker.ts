// Per-session counter of "same-shape" ad-hoc aggregations, used to nudge the
// agent to call `define_metric` instead of repeatedly hand-writing the same
// aggregation as a SQL query.
//
// Why a separate module (not a new tool category / not a new governance
// mechanism): the existing `AgentToolCategory = 'navigation' | 'substantive'`
// budget is about *cost* (quota per session). "When should the agent consider
// promoting a query to a reusable metric?" is a *trigger condition*, not a cost
// cap. Mixing them would require a new category for the 4 new tools and force
// quota changes that don't reflect actual cost. Keeping them separate means:
//   - The 4 new tools continue to consume the existing `substantive` quota.
//   - The tracker only injects a hint into the system prompt; the LLM decides
//     whether to call `define_metric`. There is no enforcement on the tool
//     path itself.
//
// Fingerprint = (table, aggregation, expression) where:
//   - table      = the FROM-clause table reference (normalized, lowercased,
//                  quotes/backticks stripped).
//   - aggregation = the SQL function name (sum/count/avg/min/max/count_distinct).
//   - expression  = the argument inside the aggregation, or '*' for COUNT(*).
// This intentionally ignores WHERE, ORDER BY, LIMIT, etc. — the spec calls for
// "完全相同参数组合" (exactly identical parameter combination), not a semantic
// similarity judgment, so we are explicitly NOT doing schema or value matching.

const REPEAT_THRESHOLD = 2;

export interface PatternFingerprint {
  table: string;
  aggregation: string;
  expression: string;
}

export interface RepeatedPattern extends PatternFingerprint {
  count: number;
}

// Aggregations we recognise as a top-level call. The optional inner `(distinct\s+)?`
// captures the in-argument `distinct` keyword so `count(distinct x)` normalises
// to the same key as `count_distinct(x)`. Group 1 is the function name (one of
// sum/avg/min/max/count/count_distinct); group 2 is the optional `distinct `
// prefix inside the parens; group 3 is the argument (a column, `*`, or for
// `count(distinct x)` it is just `x` because the regex is non-greedy).
const AGG_PATTERN = /\b(sum|avg|min|max|count(?:_distinct)?)\s*\(\s*(distinct\s+)?([^)]*?)\s*\)/i;
const FROM_PATTERN = /\bfrom\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w]+)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w]+)){0,2})/i;

function normalizeIdentifier(value: string): string {
  return value
    .replace(/["`[\]]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function normalizeExpression(value: string): string {
  return value
    .replace(/["`[\]]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * Extract a stable (table, aggregation, expression) fingerprint from a SQL
 * string. Returns null when the SQL doesn't look like a top-level aggregation
 * — we deliberately don't count trivial lookups (`SELECT * FROM tbl`) since
 * the spec only applies to "ad hoc aggregation queries".
 */
export function extractPatternFingerprint(sql: string): PatternFingerprint | null {
  const trimmed = sql.trim();
  if (!trimmed) return null;
  const aggMatch = trimmed.match(AGG_PATTERN);
  const fromMatch = trimmed.match(FROM_PATTERN);
  if (!aggMatch || !fromMatch) return null;
  const baseAgg = aggMatch[1].toLowerCase();
  // ClickHouse's `count(distinct x)` and the SQL-standard `count_distinct(x)`
  // both normalise to the same `count_distinct` key. The argument captured
  // when `distinct` is a separate keyword may include a leading space, which
  // we strip here.
  const aggregation = baseAgg === 'count' && aggMatch[2] ? 'count_distinct' : baseAgg;
  const rawExpression = aggMatch[3].trim();
  const expression = aggregation === 'count' && rawExpression === '*'
    ? '*'
    : normalizeExpression(rawExpression);
  return {
    table: normalizeIdentifier(fromMatch[1]),
    aggregation,
    expression
  };
}

function fingerprintKey(fp: PatternFingerprint): string {
  return `${fp.table}|${fp.aggregation}|${fp.expression}`;
}

export class MetricPatternTracker {
  private readonly bySession = new Map<string, Map<string, PatternFingerprint & { count: number }>>();

  /**
   * Record one observation. Returns the new count for the pattern, or null when
   * the SQL did not look like a top-level aggregation.
   */
  record(sessionId: string, sql: string): { fingerprint: PatternFingerprint; count: number } | null {
    if (!sessionId) return null;
    const fingerprint = extractPatternFingerprint(sql);
    if (!fingerprint) return null;
    const sessionMap = this.bySession.get(sessionId) ?? new Map();
    const key = fingerprintKey(fingerprint);
    const existing = sessionMap.get(key);
    const next = existing ? { ...existing, count: existing.count + 1 } : { ...fingerprint, count: 1 };
    sessionMap.set(key, next);
    this.bySession.set(sessionId, sessionMap);
    return { fingerprint, count: next.count };
  }

  /**
   * List patterns whose observed count has reached the repeat threshold in
   * this session. Sorted by count desc, then by table/aggregation/expression
   * for stable ordering.
   */
  repeated(sessionId: string): RepeatedPattern[] {
    const sessionMap = this.bySession.get(sessionId);
    if (!sessionMap) return [];
    const out: RepeatedPattern[] = [];
    for (const entry of sessionMap.values()) {
      if (entry.count >= REPEAT_THRESHOLD) {
        out.push({
          table: entry.table,
          aggregation: entry.aggregation,
          expression: entry.expression,
          count: entry.count
        });
      }
    }
    return out.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return `${a.table}|${a.aggregation}|${a.expression}`.localeCompare(
        `${b.table}|${b.aggregation}|${b.expression}`
      );
    });
  }

  /**
   * Build a short prompt hint that names the patterns the agent has already
   * seen repeatedly. Returns null when there are none (so the service can skip
   * injecting an empty section).
   */
  hint(sessionId: string): string | null {
    const list = this.repeated(sessionId);
    if (list.length === 0) return null;
    const lines = list.map(
      (p) => `- ${p.aggregation}(${p.expression}) over ${p.table} — seen ${p.count}×`
    );
    return [
      'Repeated aggregation patterns in this session (consider calling define_metric to save as a reusable metric):',
      ...lines
    ].join('\n');
  }

  /** Test-only escape hatch. */
  reset(sessionId?: string): void {
    if (!sessionId) {
      this.bySession.clear();
      return;
    }
    this.bySession.delete(sessionId);
  }
}

export const metricPatternTracker = new MetricPatternTracker();

/** Test-only escape hatch for the module singleton. */
export function __resetMetricPatternTrackerForTesting(sessionId?: string): void {
  metricPatternTracker.reset(sessionId);
}
