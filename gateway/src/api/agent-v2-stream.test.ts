// Regression test for the Batch 4.1/4.2 stream-v2 InvalidPromptError.
//
// handleAgentStreamV2 builds its history via buildHistoryMessages, whose
// first element is ALWAYS { role: 'system' }. The AI SDK rejects system
// roles inside `messages` — like the legacy manual loop, the handler must
// split the head element out into the `system` option. Passing the whole
// array through threw `AI_InvalidPromptError: Invalid prompt: System
// messages are not allowed...` on EVERY send (user-visible as an instant
// "An error occurred").
//
// Strategy mirrors src/agents/service.test.ts: the real handler end to end,
// stubbing only the OpenAI-compatible chat classes (network) and the DB.
import { afterEach, beforeEach, describe, expect, test, mock } from 'bun:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';

import { handleAgentStreamV2 } from './agent-v2';
import type { Env, Identity } from '../types';

type AiScript = Array<Record<string, unknown>>;
let aiStreams: AiScript[] = [];

function aiUsage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheMiss: undefined },
    outputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheMiss: undefined },
    totalTokens: { total: 15, noCache: 15, cacheRead: undefined, cacheMiss: undefined }
  };
}

mock.module('@ai-sdk/openai', () => ({
  createOpenAI: () => ({
    chat: () => serve(),
    responses: () => serve()
  })
}));

function serve() {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'summary sentence' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: aiUsage(),
      warnings: []
    }),
    doStream: async () => {
      const next = aiStreams.shift();
      return { stream: convertArrayToReadableStream(((next ?? []) as never[])) };
    }
  });
}

let dbWrites: Array<{ sql: string; params: unknown[] }> = [];

function makeFakeDB(): unknown {
  const connRow = {
    id: 'dc-1',
    name: 'Test DB',
    db_type: 'postgres',
    config_json: '{}',
    created_by: 'u',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  const modelRow = {
    id: 'm1',
    name: 'DeepSeek',
    provider: 'deepseek',
    providerAlias: null,
    providerBaseUrl: null,
    model: 'deepseek-chat',
    is_default: 1
  };
  const makeStatement = (sql: string, params: unknown[] = []) => {
    const exec = async (): Promise<{ results: unknown[] }> => {
      if (sql.includes('ai_shared_models')) return { results: [modelRow] };
      if (sql.includes('data_connections')) return { results: [connRow] };
      return { results: [] };
    };
    return {
      bind: (...next: unknown[]) => makeStatement(sql, next),
      all: exec,
      first: async () => null,
      run: async () => {
        // Capture writes so tests can assert what actually got persisted.
        dbWrites.push({ sql, params });
        return {};
      }
    };
  };
  return {
    prepare: (sql: string) => makeStatement(sql),
    batch: async () => []
  };
}

const makeEnv = () =>
  ({
    DB: makeFakeDB(),
    LITELLM_PROXY_URL: 'http://litellm.test:4000/v1',
    LITELLM_MASTER_KEY: 'test-master'
  }) as unknown as Env;

const makeCtx = () =>
  ({
    orgId: 'org-1',
    organizationId: 'org-1',
    sub: 'user-1'
  }) as unknown as Identity;

function v2Request(body: unknown): Request {
  return new Request('https://gateway/api/ai-chat/stream-v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

const uiMessage = (text: string) => ({
  id: 'msg-1',
  role: 'user' as const,
  parts: [{ type: 'text', text }]
});

async function collectChunks(response: Response): Promise<Array<Record<string, unknown>>> {
  const raw = await response.text();
  const out: Array<Record<string, unknown>> = [];
  for (const block of raw.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      try {
        out.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON beats.
      }
    }
  }
  return out;
}

beforeEach(() => {
  aiStreams = [];
  dbWrites = [];
});

afterEach(() => {
  aiStreams = [];
  dbWrites = [];
});

/** `duration_ms` value bound on the assistant row's INSERT. */
function persistedDurationMs(): unknown {
  for (const write of dbWrites) {
    if (!write.sql.includes('INSERT INTO agent_messages')) continue;
    const columns = write.sql
      .slice(write.sql.indexOf('(') + 1, write.sql.indexOf(')'))
      .split(',')
      .map((column) => column.trim());
    const index = columns.indexOf('duration_ms');
    if (index >= 0) return write.params[index];
  }
  return undefined;
}

/** Tool-call array persisted on the assistant row (tool_calls_json). */
function persistedToolCalls(): Array<Record<string, unknown>> | null {
  for (const write of dbWrites) {
    if (!write.sql.includes('INSERT INTO agent_messages')) continue;
    for (const param of write.params) {
      if (typeof param !== 'string' || !param.trimStart().startsWith('[')) continue;
      try {
        const parsed = JSON.parse(param) as unknown;
        if (
          Array.isArray(parsed) &&
          parsed.length > 0 &&
          parsed.every(
            (entry) =>
              !!entry &&
              typeof entry === 'object' &&
              'name' in (entry as Record<string, unknown>) &&
              'status' in (entry as Record<string, unknown>)
          )
        ) {
          return parsed as Array<Record<string, unknown>>;
        }
      } catch {
        // Not JSON — keep looking.
      }
    }
  }
  return null;
}

describe('handleAgentStreamV2 system prompt handling', () => {
  test('streams a text answer end to end without InvalidPromptError', async () => {
    aiStreams = [
      [
        { type: 'reasoning-start', id: 'r0' },
        {
          type: 'reasoning-delta',
          id: 'r0',
          delta: 'Let me think about this query carefully. '.repeat(8)
        },
        { type: 'reasoning-end', id: 'r0' },
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'Here are your results' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: aiUsage()
        }
      ]
    ];
    const res = await handleAgentStreamV2(
      makeEnv(),
      makeCtx(),
      v2Request({ messages: [uiMessage('run a sales query')] })
    );
    expect(res.status).toBe(200);
    const chunks = await collectChunks(res);
    const types = chunks.map((c) => c.type);
    // Auto-created thread announces itself first.
    expect(types[0]).toBe('data-thread');
    expect(types).toContain('text-delta');
    expect(types).not.toContain('error');
    const answer = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.delta)
      .join('');
    expect(answer).toBe('Here are your results');
  });

  test('persists the step on every recorded tool call', async () => {
    // History rebuilds the interleaved commentary/tool order from `step`.
    // Without it every tool sorted to the end of the transcript (all
    // commentary first, then all tools) after a refresh.
    aiStreams = [
      [
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Inspecting the schema first' },
        { type: 'text-end', id: 't1' },
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'run_select_query',
          // Mock models carry tool input as a JSON string.
          input: JSON.stringify({ sql: 'SELECT 1' }),
          providerExecuted: false
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: aiUsage()
        }
      ],
      [
        { type: 'text-start', id: 't2' },
        { type: 'text-delta', id: 't2', delta: 'Report ready.' },
        { type: 'text-end', id: 't2' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: aiUsage()
        }
      ]
    ];
    const res = await handleAgentStreamV2(
      makeEnv(),
      makeCtx(),
      v2Request({ messages: [uiMessage('run a sales query')] })
    );
    expect(res.status).toBe(200);
    // Drain the stream: persistence happens in the stream's onFinish.
    const chunks = await collectChunks(res);
    expect(chunks.map((c) => c.type)).not.toContain('error');
    const calls = persistedToolCalls();
    expect(calls).not.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls?.[0]).toMatchObject({ name: 'run_select_query', step: 1 });
    // The turn duration rides along so a refreshed thread can still say
    // "Worked for 36s" instead of a bare "Completed".
    expect(persistedDurationMs()).toBeNumber();
  });

  test('streams thinking summaries captured from raw reasoning_content', async () => {
    // Chat-completions thinking (DeepSeek reasoning_content) is not a
    // first-class AI SDK part: without manual extraction the thinking
    // summaries silently vanish (neither streamed nor persisted).
    aiStreams = [
      [
        {
          type: 'raw',
          rawValue: { choices: [{ delta: { reasoning_content: 'Query plan analysis. '.repeat(12) } }] }
        },
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'Here are your results' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: aiUsage()
        }
      ]
    ];
    const res = await handleAgentStreamV2(
      makeEnv(),
      makeCtx(),
      v2Request({ messages: [uiMessage('run a sales query')] })
    );
    expect(res.status).toBe(200);
    const chunks = await collectChunks(res);
    const types = chunks.map((c) => c.type);
    // The model-generated step summary streams as a native reasoning part
    // so the console renders it in the trace timeline live. Activity titles
    // are normalized to open with the action, so the first letter is
    // capitalized ("summary sentence" → "Summary sentence").
    const start = chunks.find((c) => c.type === 'reasoning-start');
    expect(start).toMatchObject({ id: 'thinking-step-1' });
    const deltas = chunks
      .filter((c) => c.type === 'reasoning-delta' && c.id === 'thinking-step-1')
      .map((c) => c.delta)
      .join('');
    expect(deltas).toContain('Summary sentence');
    expect(types).toContain('reasoning-end');
    expect(types).not.toContain('error');
  });
});
