// Phase B — mock LLM contract: disabled by default, deterministic per scenario.
//
// `handleMockAgentStream` must return null unless E2E_MOCK_LLM=1 (production
// path untouched), pick the scenario from the `[mock:...]` token in the last
// user message, and emit the same content on the v1 (custom SSE) and v2
// (UIMessage) wire formats.
import { describe, expect, test } from 'bun:test';

import { detectMockScenario, handleMockAgentStream, isMockLlmEnabled } from './mock-llm';
import type { Env } from '../types';

function req(text: string): Request {
  return new Request('http://x/api/ai-chat/stream-v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: text }] })
  });
}

async function sseTexts(res: Response): Promise<string[]> {
  const raw = await res.text();
  return raw
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data:'))
    .map((chunk) => chunk.slice('data:'.length).trim())
    .filter((payload) => payload !== '[DONE]');
}

describe('mock-llm gate', () => {
  test('disabled unless E2E_MOCK_LLM=1', async () => {
    expect(isMockLlmEnabled({} as Env)).toBe(false);
    expect(isMockLlmEnabled({ E2E_MOCK_LLM: '0' } as Env)).toBe(false);
    expect(isMockLlmEnabled({ E2E_MOCK_LLM: '1' } as Env)).toBe(true);
    const res = await handleMockAgentStream({} as Env, req('hi [mock:text]'), true);
    expect(res.status).toBe(503);
  });

  test('scenario token detection defaults to text', () => {
    expect(detectMockScenario({ messages: [{ role: 'user', content: 'hi [mock:tool]' }] })).toBe('tool');
    expect(detectMockScenario({ messages: [{ role: 'user', content: 'hi [mock:tool-error]' }] })).toBe('tool-error');
    expect(detectMockScenario({ messages: [{ role: 'user', content: 'hi [mock:long]' }] })).toBe('long');
    expect(detectMockScenario({ messages: [{ role: 'user', content: 'hi [mock:abort]' }] })).toBe('abort');
    expect(detectMockScenario({ messages: [{ role: 'user', content: 'plain question' }] })).toBe('text');
    expect(detectMockScenario({})).toBe('text');
  });

  test('v1 text scenario emits text-delta + done', async () => {
    const res = (await handleMockAgentStream({ E2E_MOCK_LLM: '1' } as Env, req('q [mock:text]'), false))!;
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    const events = (await sseTexts(res)).map((p) => JSON.parse(p) as { type: string; text?: string });
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'done']);
    expect(events[0].text).toContain('265.45');
  });

  test('v1 tool scenario emits tool-call/tool-complete/text/done', async () => {
    const res = (await handleMockAgentStream({ E2E_MOCK_LLM: '1' } as Env, req('q [mock:tool]'), false))!;
    const events = (await sseTexts(res)).map((p) => JSON.parse(p) as { type: string });
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'tool-call', 'tool-complete', 'text-delta', 'done']);
  });

  test('v1 abort scenario has no terminal event', async () => {
    const res = (await handleMockAgentStream({ E2E_MOCK_LLM: '1' } as Env, req('q [mock:abort]'), false))!;
    const events = (await sseTexts(res)).map((p) => JSON.parse(p) as { type: string });
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'text-delta']);
  });

  test('v2 text scenario emits start/text chunks/finish', async () => {
    const res = (await handleMockAgentStream({ E2E_MOCK_LLM: '1' } as Env, req('q [mock:text]'), true))!;
    const events = (await sseTexts(res)).map((p) => JSON.parse(p) as { type: string });
    expect(events[0]).toEqual({ type: 'start', messageId: 'mock-msg-1' });
    expect(events.map((e) => e.type)).toContain('finish');
    const deltas = events.filter((e) => e.type === 'text-delta') as Array<{ delta: string }>;
    expect(deltas.map((d) => d.delta).join('')).toContain('265.45');
  });

  test('v2 tool fixture matches the real query_file argument/result shape', async () => {
    const res = (await handleMockAgentStream({ E2E_MOCK_LLM: '1' } as Env, req('q [mock:tool]'), true))!;
    const events = (await sseTexts(res)).map((p) => JSON.parse(p) as Record<string, unknown>);
    const inputEvent = events.find((e) => e.type === 'tool-input-available') as
      | { input?: Record<string, unknown> }
      | undefined;
    const outputEvent = events.find((e) => e.type === 'tool-output-available') as
      | { output?: Record<string, unknown> }
      | undefined;
    // query_file requires fileId + sql (not the legacy { file } shape).
    expect(typeof inputEvent?.input?.fileId).toBe('string');
    expect(typeof inputEvent?.input?.sql).toBe('string');
    expect(inputEvent?.input?.file).toBeUndefined();
    // The agent tool contract inlines literals; `?` is reserved for the
    // gateway's query_params path (metrics/explorer), not free-form agent SQL.
    expect(String(inputEvent?.input?.sql)).not.toContain('?');
    expect(outputEvent?.output?.file).toEqual({ id: 'file-1', name: 'sales.csv' });
    expect(Array.isArray(outputEvent?.output?.rows)).toBe(true);
    expect(outputEvent?.output?.rowCount).toBe(3);
  });

  test('v2 tool-error scenario emits tool-output-error', async () => {
    const res = (await handleMockAgentStream({ E2E_MOCK_LLM: '1' } as Env, req('q [mock:tool-error]'), true))!;
    const events = (await sseTexts(res)).map((p) => JSON.parse(p) as { type: string });
    expect(events.map((e) => e.type)).toContain('tool-output-error');
  });
});
