/**
 * Long-thread profiling fixtures (synthetic, zero business data).
 *
 * Builds a deterministic 300-message agent thread (alternating user/assistant
 * turns with text, thinking steps, tool calls and chart specs) plus a
 * 200-thread history list, so virtualization decisions can be measured with
 * Playwright traces instead of guessed. See
 * `docs/quality/virtualization-profile.md` for the measured numbers and the
 * `e2e/long-thread-profile.spec.ts` runner.
 *
 * Sizes are fixed on purpose: the same input must produce the same profile
 * on every run ("fixed SSE fixture" discipline from AGENTS.md).
 */

export const LONG_THREAD_ID = 'thread-long-profile';
export const LONG_THREAD_MESSAGE_COUNT = 300;
export const LONG_THREAD_LIST_COUNT = 200;

export interface FixtureMessage {
  id: string;
  threadId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  thinking?: Array<{ step: number; text: string; status: 'done' }>;
  toolCalls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    status: 'complete';
    summary: string;
    step: number;
  }>;
  chartSpecs?: Array<{ id: string; kind: 'bar'; title: string }>;
}

const BASE_TIME = Date.UTC(2026, 10, 1, 12, 0, 0);

function stamp(index: number): string {
  return new Date(BASE_TIME + index * 60_000).toISOString();
}

/** 300 deterministic messages: user question → assistant answer with a tool call. */
export function buildLongThreadMessages(count = LONG_THREAD_MESSAGE_COUNT): FixtureMessage[] {
  const messages: FixtureMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    const pair = Math.floor(i / 2);
    if (i % 2 === 0) {
      messages.push({
        id: `msg-user-${pair}`,
        threadId: LONG_THREAD_ID,
        role: 'user',
        content: `Profile question ${pair}: what drove revenue in region ${pair % 4} this quarter?`,
        createdAt: stamp(i)
      });
    } else {
      messages.push({
        id: `msg-assistant-${pair}`,
        threadId: LONG_THREAD_ID,
        role: 'assistant',
        content: `Profile answer ${pair}: revenue was driven by widgets in region ${pair % 4}, up quarter over quarter. The attached chart breaks it down by week.`,
        createdAt: stamp(i),
        thinking: [
          { step: 1, text: `Planned the query for question ${pair}.`, status: 'done' }
        ],
        toolCalls: [
          {
            id: `tool-profile-${pair}`,
            name: 'run_select_query',
            args: { sql: `SELECT week, revenue FROM fake_table WHERE region = ${pair % 4}` },
            status: 'complete',
            summary: `Ran query for question ${pair}`,
            step: 1
          }
        ],
        chartSpecs: [{ id: `chart-profile-${pair}`, kind: 'bar', title: `Revenue ${pair}` }]
      });
    }
  }
  return messages;
}

export function buildLongThreadDetail() {
  return {
    success: true,
    data: {
      id: LONG_THREAD_ID,
      userId: 'u-e2e-test',
      title: 'Long profiling thread',
      connectionId: null,
      createdAt: stamp(0),
      updatedAt: stamp(LONG_THREAD_MESSAGE_COUNT),
      messages: buildLongThreadMessages()
    }
  };
}

/** 200 deterministic threads for the history-rail (outer list) profile. */
export function buildLongThreadList() {
  const threads = [];
  for (let i = 0; i < LONG_THREAD_LIST_COUNT; i += 1) {
    threads.push({
      id: i === 0 ? LONG_THREAD_ID : `thread-profile-${i}`,
      userId: 'u-e2e-test',
      title: i === 0 ? 'Long profiling thread' : `Profile thread ${i}`,
      connectionId: null,
      preview: `Preview snippet for profile thread ${i}`,
      messageCount: i === 0 ? LONG_THREAD_MESSAGE_COUNT : 2,
      createdAt: stamp(-i),
      updatedAt: stamp(-i)
    });
  }
  return { success: true, data: { threads, nextCursor: null } };
}

/** Fixed SSE reply used when the profile streams one more answer. */
export function buildProfileStreamChunks(): unknown[] {
  return [
    { type: 'text-delta', text: 'Profiled follow-up: revenue held steady. ' },
    { type: 'text-delta', text: 'No further breakdown needed.' },
    {
      type: 'usage',
      usage: { inputTokens: 120, outputTokens: 18, totalTokens: 138 }
    },
    { type: 'done' }
  ];
}
