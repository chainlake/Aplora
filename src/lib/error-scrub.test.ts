import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  looksLikeSql,
  redactKnownIds,
  redactSecretsText,
  redactSqlText,
  scrubBreadcrumb,
  scrubSentryEvent,
  scrubUrl,
  scrubValue
} from './error-scrub.ts';

describe('redactSecretsText', () => {
  it('redacts bearer/basic credentials and key=value secrets', () => {
    assert.equal(
      redactSecretsText('call with Bearer abc123XYZ-09.~_+ABC/= first'),
      'call with Bearer [redacted] first'
    );
    assert.equal(
      redactSecretsText('headers: Basic dXNlcjpwYXNz and api_key=supersecret'),
      'headers: Basic [redacted] and api_key=[redacted]'
    );
    assert.equal(
      redactSecretsText('nothing sensitive here'),
      'nothing sensitive here'
    );
  });
});

describe('redactSqlText', () => {
  it('collapses literals but keeps structure for grouping', () => {
    const scrubbed = redactSqlText(
      "SELECT week, revenue FROM orders WHERE region = 'north' AND amount > 120.5"
    );
    assert.ok(!scrubbed.includes('north'), scrubbed);
    assert.ok(!scrubbed.includes('120.5'), scrubbed);
    assert.ok(scrubbed.includes('SELECT'), scrubbed);
    assert.ok(scrubbed.includes('FROM'), scrubbed);
  });

  it('redacts secrets embedded in SQL', () => {
    assert.ok(
      redactSqlText("SELECT * FROM t WHERE token = 'abc'").includes('token =[redacted]') ||
        !redactSqlText("SELECT * FROM t WHERE token = 'abc'").includes('abc')
    );
  });
});

describe('looksLikeSql', () => {
  it('detects SQL and tool-call query shapes', () => {
    assert.equal(looksLikeSql('SELECT a FROM b'), true);
    assert.equal(looksLikeSql('run_select_query failed'), true);
    assert.equal(looksLikeSql('just a chat reply'), false);
  });
});

describe('redactKnownIds + scrubUrl', () => {
  const ids = ['org-tenant-1', 'ws-9', 'thread-abc'];

  it('replaces known tenant/workspace/thread ids everywhere', () => {
    assert.equal(
      redactKnownIds('workspace ws-9 in org org-tenant-1 thread thread-abc', ids),
      'workspace [redacted] in org [redacted] thread [redacted]'
    );
  });

  it('collapses UUID segments and sensitive query params', () => {
    const scrubbed = scrubUrl(
      'https://gateway.example.com/api/ai-chat/threads/123e4567-e89b-12d3-a456-426614174000?token=zzz&limit=30',
      ids
    );
    assert.ok(!scrubbed.includes('123e4567'), scrubbed);
    assert.ok(scrubbed.includes('token=%5Bredacted%5D') || scrubbed.includes('token=[redacted]'), scrubbed);
    assert.ok(scrubbed.includes('limit=30'), scrubbed);
  });
});

describe('scrubValue', () => {
  it('drops result/chart/attachment payloads and headers, keeps scalars', () => {
    const out = scrubValue(
      {
        message: 'ok',
        queryResults: { rows: [{ a: 1 }] },
        chartData: [1, 2, 3],
        attachments: [{ fileId: 'f1', bytes: '...' }],
        headers: { Authorization: 'Bearer abc', 'content-type': 'application/json' },
        sql: "SELECT * FROM t WHERE x = 'secret-value'"
      },
      { knownIds: [] }
    ) as Record<string, unknown>;
    assert.equal(out.queryResults, '[scrubbed]');
    assert.equal(out.chartData, '[scrubbed]');
    assert.equal(out.attachments, '[scrubbed]');
    assert.deepEqual(out.headers, { Authorization: '[redacted]', 'content-type': 'application/json' });
    assert.ok(!(out.sql as string).includes('secret-value'));
  });

  it('drops row arrays but keeps scalar lists', () => {
    assert.equal(scrubValue([{ a: 1 }, { a: 2 }], {}), '[scrubbed]');
    assert.deepEqual(scrubValue(['a', 'b'], {}), ['a', 'b']);
  });
});

describe('scrubBreadcrumb', () => {
  it('strips fetch bodies (SSE payloads never logged)', () => {
    const out = scrubBreadcrumb(
      {
        category: 'fetch',
        data: {
          method: 'POST',
          url: 'https://gateway.example.com/api/ai-chat/stream-v2?token=abc',
          status_code: 200,
          request_body: 'messages=[...500KB of SSE...]',
          response_body: 'data: {...}'
        }
      },
      { knownIds: [] }
    );
    assert.deepEqual(out?.data, {
      method: 'POST',
      url: 'https://gateway.example.com/api/ai-chat/stream-v2?token=%5Bredacted%5D',
      status_code: 200
    });
  });

  it('scrubs console messages', () => {
    const out = scrubBreadcrumb(
      { category: 'console', message: "query failed: SELECT * FROM t WHERE x = 'v'" },
      {}
    );
    assert.ok(!(out?.message ?? '').includes("'v'"));
  });
});

describe('scrubSentryEvent', () => {
  it('scrubs exceptions, request, user PII and breadcrumbs end to end', () => {
    const event = scrubSentryEvent(
      {
        message: 'failed for workspace ws-9',
        exception: {
          values: [{ type: 'Error', value: "Bearer tok-1\nSELECT * FROM t WHERE a = 'x'" }]
        },
        request: {
          url: 'https://gateway.example.com/api/ai-chat/threads/thread-abc',
          headers: { authorization: 'Bearer tok-1' },
          cookies: 'session=1',
          data: { rows: [{ secret: 1 }] }
        },
        user: { id: 'ws-9', email: 'a@b.c', name: 'Somebody' },
        breadcrumbs: [
          { category: 'fetch', data: { method: 'GET', url: 'https://x/y?token=t', status_code: 200, response_body: 'data: ...' } }
        ]
      },
      { knownIds: ['ws-9', 'thread-abc'] }
    );
    assert.ok(!(event.message ?? '').includes('ws-9'));
    const value = event.exception?.values?.[0]?.value ?? '';
    assert.ok(!value.includes('tok-1') && !value.includes("'x'"), value);
    assert.ok((event.request?.url ?? '').includes('[redacted]'));
    assert.deepEqual(event.request?.headers, { authorization: '[redacted]' });
    assert.ok(!('cookies' in (event.request ?? {})));
    assert.deepEqual(event.request?.data, { rows: '[scrubbed]' });
    assert.deepEqual(event.user, { id: '[redacted]' });
    const crumbs = Array.isArray(event.breadcrumbs) ? event.breadcrumbs : event.breadcrumbs?.values;
    assert.equal(crumbs?.length, 1);
    assert.ok(!JSON.stringify(crumbs?.[0]?.data ?? {}).includes('response_body'));
  });
});
