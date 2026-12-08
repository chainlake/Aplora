import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage
} from 'ai';
import { failure, sse } from '../lib/http';
import type { Env } from '../types';

/**
 * Phase B — deterministic mock LLM for E2E (test mode only).
 *
 * Activated ONLY when `E2E_MOCK_LLM=1` is set on the gateway env. The hook
 * lives in `src/index.ts` ahead of the real `/api/ai-chat/stream` and
 * `/api/ai-chat/stream-v2` handlers; when the flag is unset (always the
 * case in production) this module is never reached and the production
 * inference path is byte-for-byte unchanged.
 *
 * Scenario selection: the last user message text may contain one token
 * `[mock:<scenario>]`. The console sends it verbatim inside the prompt, so
 * no console/gateway protocol change is needed. Unknown/absent token →
 * `text` scenario.
 *
 * Scenarios (identical content on v1 + v2, only the wire format differs):
 * - `text`       plain text answer with a fixed citation sentence.
 * - `tool`       one `query_file` tool call + completion + text citing rows.
 * - `tool-error` tool call whose execution fails; client must surface retry.
 * - `long`       ~20KB of repeated text (overflow/virtualization check).
 * - `abort`      stream ends abruptly mid-text with NO terminal event,
 *                simulating a mid-stream cutoff (client must settle, not spin).
 *
 * No token is consumed, no LiteLLM/connector traffic happens.
 */
export type MockScenario = 'text' | 'tool' | 'tool-error' | 'long' | 'abort';

export const MOCK_SCENARIOS: readonly MockScenario[] = ['text', 'tool', 'tool-error', 'long', 'abort'];

const SCENARIO_TOKEN_RE = /\[mock:(text|tool|tool-error|long|abort)\]/;

export function isMockLlmEnabled(env: Env): boolean {
  return env.E2E_MOCK_LLM === '1';
}

/** Extract the scenario token from the last user text part of a chat body. */
export function detectMockScenario(body: unknown): MockScenario {
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> } | null)?.messages;
  if (!Array.isArray(messages)) return 'text';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    const hit = SCENARIO_TOKEN_RE.exec(text);
    if (hit) return hit[1] as MockScenario;
    return 'text';
  }
  return 'text';
}

const FIXTURE_TEXT =
  'Mock answer (E2E fixture): north region widget sales total 265.45 ' +
  'across 3 orders (1001, 1003, 1008). Source: sales.csv.';

const TOOL_CALL_ID = 'mock-call-1';

// Mirror the real `query_file` tool contract (`fileId` + SQL, result with
// `file`/`columns`/`rows`/`rowCount`) so E2E fixtures never teach the UI or
// future tests an argument shape the production schema rejects.
const MOCK_QUERY_FILE_ARGS = {
  fileId: 'file-1',
  sql: "SELECT order_id FROM read_csv_auto('s3://chainlake-agent-files/sales.csv') LIMIT 200"
} as const;
const MOCK_QUERY_FILE_RESULT = {
  file: { id: 'file-1', name: 'sales.csv' },
  columns: [{ name: 'order_id', type: 'Int64' }],
  rows: [{ order_id: 1001 }, { order_id: 1003 }],
  rowCount: 3
} as const;

function v1Events(scenario: MockScenario): Array<Record<string, unknown>> {
  switch (scenario) {
    case 'tool':
      return [
        { type: 'text-delta', text: 'Checking the uploaded file first. ' },
        { type: 'tool-call', tool: 'query_file', args: MOCK_QUERY_FILE_ARGS, step: 1, toolCallId: TOOL_CALL_ID },
        {
          type: 'tool-complete',
          toolCallId: TOOL_CALL_ID,
          tool: 'query_file',
          step: 1,
          summary: '3 rows matched',
          result: MOCK_QUERY_FILE_RESULT
        },
        { type: 'text-delta', text: FIXTURE_TEXT },
        { type: 'done' }
      ];
    case 'tool-error':
      return [
        { type: 'tool-call', tool: 'query_file', args: MOCK_QUERY_FILE_ARGS, step: 1, toolCallId: TOOL_CALL_ID },
        { type: 'error', error: 'Mock tool failure (E2E fixture): query_file timed out.', retryable: true }
      ];
    case 'long':
      return [
        ...Array.from({ length: 200 }, (_, i) => ({ type: 'text-delta', text: `row ${i + 1}/200: lorem ipsum dolor sit amet. ` })),
        { type: 'done' }
      ];
    case 'abort':
      // Deliberately NO terminal event: the client must settle, not spin.
      return [{ type: 'text-delta', text: 'Partial answer befo' }, { type: 'text-delta', text: 're cutoff…' }];
    case 'text':
    default:
      return [{ type: 'text-delta', text: FIXTURE_TEXT }, { type: 'done' }];
  }
}

function v1Stream(scenario: MockScenario): Response {
  const events = v1Events(scenario);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(sse(event));
      controller.close();
    }
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }
  });
}

function v2Stream(scenario: MockScenario): Response {
  const stream = createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      writer.write({ type: 'start', messageId: 'mock-msg-1' });
      const text = (id: string, delta: string) => {
        writer.write({ type: 'text-start', id });
        writer.write({ type: 'text-delta', id, delta });
        writer.write({ type: 'text-end', id });
      };
      switch (scenario) {
        case 'tool':
          writer.write({ type: 'start-step' });
          writer.write({
            type: 'tool-input-start',
            toolCallId: TOOL_CALL_ID,
            toolName: 'query_file'
          });
          writer.write({
            type: 'tool-input-available',
            toolCallId: TOOL_CALL_ID,
            toolName: 'query_file',
            input: MOCK_QUERY_FILE_ARGS
          });
          writer.write({
            type: 'tool-output-available',
            toolCallId: TOOL_CALL_ID,
            output: MOCK_QUERY_FILE_RESULT
          });
          writer.write({ type: 'finish-step' });
          text('t1', FIXTURE_TEXT);
          break;
        case 'tool-error':
          writer.write({ type: 'start-step' });
          writer.write({
            type: 'tool-input-start',
            toolCallId: TOOL_CALL_ID,
            toolName: 'query_file'
          });
          writer.write({
            type: 'tool-input-available',
            toolCallId: TOOL_CALL_ID,
            toolName: 'query_file',
            input: MOCK_QUERY_FILE_ARGS
          });
          writer.write({
            type: 'tool-output-error',
            toolCallId: TOOL_CALL_ID,
            errorText: 'Mock tool failure (E2E fixture): query_file timed out.'
          });
          writer.write({ type: 'finish-step' });
          break;
        case 'long':
          writer.write({ type: 'text-start', id: 't-long' });
          for (let i = 1; i <= 200; i++) {
            writer.write({ type: 'text-delta', id: 't-long', delta: `row ${i}/200: lorem ipsum dolor sit amet. ` });
          }
          writer.write({ type: 'text-end', id: 't-long' });
          break;
        case 'abort':
          // Deliberately NO finish/finish-step: simulates a mid-stream cutoff.
          writer.write({ type: 'text-start', id: 't-abort' });
          writer.write({ type: 'text-delta', id: 't-abort', delta: 'Partial answer before cutoff…' });
          return;
        case 'text':
        default:
          text('t1', FIXTURE_TEXT);
          break;
      }
      writer.write({ type: 'finish', finishReason: 'stop' });
    }
  });
  return createUIMessageStreamResponse({ stream });
}

export async function handleMockAgentStream(env: Env, request: Request, v2: boolean): Promise<Response> {
  // Defensive: route() already checks isMockLlmEnabled, but never let a
  // mis-wired call fall through to inference silently.
  if (!isMockLlmEnabled(env)) return failure('Mock LLM is not enabled.', 503);
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    return failure('messages[] is required.');
  }
  return v2 ? v2Stream(detectMockScenario(body)) : v1Stream(detectMockScenario(body));
}
