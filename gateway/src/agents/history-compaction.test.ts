// Tests for compactConversationHistory: priority budgeting (P2) — newest
// turn whole, earlier assistant turns keep head + [Previous tool results], earlier
// user turns shortened; whole-turn drops are the last resort.

import { describe, expect, test } from 'bun:test';

import {
  buildToolDigest,
  compactConversationHistory,
  DEFAULT_HISTORY_MAX_CHARS,
  MAX_HISTORY_CHARS
} from './service';

const user = (content: string) => ({ role: 'user' as const, content });
const assistant = (content: string) => ({ role: 'assistant' as const, content });

describe('compactConversationHistory', () => {
  test('short history passes through with the current message appended', () => {
    const out = compactConversationHistory([user('hi'), assistant('hello')], 'how are you?');
    expect(out).toEqual([user('hi'), assistant('hello'), user('how are you?')]);
  });

  test('does not duplicate when the current message is already last', () => {
    const out = compactConversationHistory([user('hi'), user('how are you?')], 'how are you?');
    expect(out).toEqual([user('hi'), user('how are you?')]);
  });

  test('drops oldest turns beyond a small budget but always keeps the newest', () => {
    const big = 'x'.repeat(MAX_HISTORY_CHARS);
    const out = compactConversationHistory(
      [user('old question'), assistant('old answer'), user('mid')],
      big,
      MAX_HISTORY_CHARS
    );
    // Newest (the big current message) always kept; older turns dropped.
    expect(out.at(-1)).toEqual(user(big));
    expect(out.length).toBeLessThan(4);
  });

  test('keeps whole older turns while they fit, preserving order', () => {
    const filler = 'y'.repeat(MAX_HISTORY_CHARS - 100);
    const out = compactConversationHistory(
      [user('q1'), assistant('a1'), user(filler)],
      'new?',
      MAX_HISTORY_CHARS
    );
    expect(out[0]).toEqual(user('q1'));
    expect(out.at(-1)).toEqual(user('new?'));
    const total = out.reduce((sum, turn) => sum + turn.content.length, 0);
    expect(total).toBeLessThanOrEqual(MAX_HISTORY_CHARS + 'new?'.length);
  });

  test('empty history yields just the current message', () => {
    expect(compactConversationHistory([], 'hello?')).toEqual([user('hello?')]);
  });

  test('default budget is significantly larger than the legacy 6000', () => {
    expect(DEFAULT_HISTORY_MAX_CHARS).toBeGreaterThan(MAX_HISTORY_CHARS);
    const filler = 'y'.repeat(MAX_HISTORY_CHARS * 2);
    const out = compactConversationHistory([user('q1'), assistant('a1')], filler);
    // Fits in the default budget — nothing shortened.
    expect(out[0]).toEqual(user('q1'));
    expect(out[1]).toEqual(assistant('a1'));
  });

  test('older assistant turns keep their tool digest instead of being dropped', () => {
    const early = `early answer body ${'z'.repeat(3000)}\n\n[Previous tool results]\n• query_file({"fileId":"f1"}): {"rows":[]}`;
    // Budget fits the shortened form (head 1500 + digest) but not the whole turn.
    const out = compactConversationHistory(
      [user('q1'), assistant(early), user('mid')],
      'new?',
      2600
    );
    expect(out.at(-1)).toEqual(user('new?'));
    const kept = out.find((t) => t.role === 'assistant');
    expect(kept).toBeDefined();
    expect(kept!.content).toContain('[Previous tool results]');
    expect(kept!.content).toContain('query_file');
    expect(kept!.content.length).toBeLessThan(early.length);
  });

  test('budget is configurable via the third argument', () => {
    const out = compactConversationHistory([user('aaa'), assistant('bbb')], 'ccc?', 10);
    expect(out.at(-1)).toEqual(user('ccc?'));
  });
});

describe('buildToolDigest', () => {
  test('compresses calls with arg/result sketches and entity ids', () => {
    const digest = buildToolDigest([
      {
        name: 'query_file',
        args: { fileId: 'f1', sql: 'SELECT 1' },
        status: 'complete',
        result: { file: 'f1', rows: [{ a: 1 }] }
      },
      {
        name: 'read_file',
        args: { fileId: 'f2' },
        status: 'complete',
        result: { text: 'hello world' }
      }
    ]);
    expect(digest).toContain('query_file');
    expect(digest).toContain('read_file');
    expect(digest).toContain('fileId=f1');
    expect(digest.length).toBeLessThanOrEqual(2000 + 1);
  });

  test('keeps the persisted app id so follow-up turns patch instead of re-rendering', () => {
    const digest = buildToolDigest([
      {
        name: 'render_app',
        args: { title: 'Sales' },
        status: 'complete',
        result: { ok: true, appId: 'app-1', versionNo: 1 }
      },
      {
        name: 'patch_app',
        args: { appId: 'app-1', baseVersion: 1 },
        status: 'complete',
        result: { ok: true, appId: 'app-1', versionNo: 2 }
      }
    ]);
    expect(digest).toContain('appId=app-1');
  });

  test('skips failed calls and never throws on unserializable results', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const digest = buildToolDigest([
      { name: 'bad', args: {}, status: 'failed', result: { error: 'nope' } },
      { name: 'weird', args: {}, status: 'complete', result: circular }
    ]);
    expect(digest).not.toContain('bad(');
    expect(digest).toContain('weird(');
  });
});

describe('2.0 repro: render_dashboard results must survive history trim', () => {
  test('oversized render_dashboard result keeps title/charts/parseable dsl', async () => {
    const { trimToolResultForHistory } = await import('./service');
    const bigSeries = Array.from({ length: 2000 }, (_, i) => i);
    const result = {
      ok: true,
      title: 'Big Board',
      charts: 2,
      stats: 0,
      tabs: 0,
      executedQueries: 0,
      failedCount: 0,
      sections: [
        {
          type: 'chart',
          title: 'C1',
          data: { categories: ['a', 'b'], series: [{ name: 's', data: bigSeries }] }
        },
        {
          type: 'chart',
          title: 'C2',
          data: { categories: ['a', 'b'], series: [{ name: 's', data: bigSeries }] }
        }
      ],
      dsl: {
        version: '1',
        title: 'Big Board',
        sections: [
          {
            type: 'chart',
            title: 'C1',
            chart_type: 'bar',
            data: { categories: ['a', 'b'], series: [{ name: 's', data: bigSeries }] }
          },
          {
            type: 'chart',
            title: 'C2',
            chart_type: 'bar',
            data: { categories: ['a', 'b'], series: [{ name: 's', data: bigSeries }] }
          }
        ]
      }
    };
    expect(JSON.stringify(result).length).toBeGreaterThan(32768);
    const trimmed = trimToolResultForHistory(result) as Record<string, unknown>;
    // Must NOT degrade to { truncated: true, preview }.
    expect(trimmed.truncated).toBeUndefined();
    expect(trimmed.title).toBe('Big Board');
    expect(trimmed.charts).toBe(2);
    expect(typeof trimmed.dsl).toBe('object');
    expect(trimmed.dslTruncated).toBe(true);
    expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(32768);
    // The capped dsl must still parse (frontend renders it) and keep shape.
    const { DashboardDSLSchema } = await import('./dashboard-dsl');
    const parsed = DashboardDSLSchema.safeParse((trimmed as { dsl?: unknown }).dsl);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.sections).toHaveLength(2);
    }
  });

  test('small render_dashboard results pass through uncapped', async () => {
    const { trimToolResultForHistory } = await import('./service');
    const small = {
      ok: true,
      title: 'T',
      charts: 1,
      sections: [],
      dsl: { title: 'T', sections: [] }
    };
    const out = trimToolResultForHistory(small) as Record<string, unknown>;
    expect(out.dslTruncated).toBeUndefined();
    expect(JSON.stringify(out)).toBe(JSON.stringify(small));
  });

  test('non-dashboard oversized results keep the legacy whole-object trim (regression)', async () => {
    const { trimToolResultForHistory } = await import('./service');
    const big = { blob: 'x'.repeat(40000) };
    const out = trimToolResultForHistory(big) as Record<string, unknown>;
    expect(out.truncated).toBe(true);
    expect(typeof out.preview).toBe('string');
  });
});
