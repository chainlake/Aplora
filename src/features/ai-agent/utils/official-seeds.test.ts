import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  toSeedMessages,
  agentRecordToMessage,
  threadMessagesToAgentMessages
} from './official-seeds.ts';
import type { AgentMessage } from './types.ts';

const base = {
  id: 'm1',
  threadId: 't1',
  role: 'assistant' as const,
  content: 'answer',
  createdAt: '2024-01-01T00:00:00Z'
};

describe('official runtime history seeds', () => {
  it('maps records to messages with null entries filtered', () => {
    const message = agentRecordToMessage({
      ...base,
      thinking: [
        null,
        { step: 1, text: 'hmm', status: 'done' }
      ] as unknown as AgentMessage['thinking'],
      toolCalls: [null] as unknown as AgentMessage['toolCalls']
    });
    assert.strictEqual(message.thinking?.length, 1);
    assert.deepStrictEqual(message.toolCalls, []);
  });

  it('seeds text + reasoning + dynamic tool + chart parts', () => {
    const seeds = toSeedMessages([
      {
        id: 'u1',
        role: 'user',
        content: 'hi',
        createdAt: 't'
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'done',
        createdAt: 't',
        thinking: [{ step: 1, text: 'thinking out loud', status: 'done' }],
        toolCalls: [
          {
            id: 'c1',
            name: 'run_select_query',
            status: 'complete',
            args: { sql: 'SELECT 1' },
            result: { rows: [] }
          },
          {
            id: 'c2',
            name: 'run_select_query',
            status: 'failed',
            args: {},
            error: 'boom'
          }
        ],
        chartSpecs: [{ chartType: 'bar', xAxis: 'x', yAxis: 'y' }]
      } as AgentMessage
    ]);
    assert.strictEqual(seeds.length, 2);
    assert.deepStrictEqual(seeds[0].parts, [{ type: 'text', text: 'hi' }]);
    const kinds = (seeds[1].parts as Array<{ type: string }>).map((p) => p.type);
    assert.deepStrictEqual(kinds, [
      'reasoning',
      'dynamic-tool',
      'dynamic-tool',
      'text',
      'data-chart'
    ]);
    const failed = seeds[1].parts[2] as { state: string; errorText: string };
    assert.strictEqual(failed.state, 'output-error');
    assert.strictEqual(failed.errorText, 'boom');
  });

  it('interleaves commentary by step and keeps the answer last', () => {
    const seeds = toSeedMessages([
      {
        id: 'a1',
        role: 'assistant',
        content: 'final answer',
        createdAt: 't',
        thinking: [
          { step: 2, text: 'second thought', status: 'done' },
          { step: 1, text: 'first thought', status: 'done' }
        ],
        commentary: [
          { step: 2, text: 'second commentary' },
          { step: 1, text: 'first commentary' }
        ],
        toolCalls: [
          { id: 'c2', name: 'run_select_query', status: 'complete', step: 2, args: {}, result: {} },
          { id: 'c1', name: 'run_select_query', status: 'complete', step: 1, args: {}, result: {} }
        ]
      } as unknown as AgentMessage
    ]);
    const parts = seeds[0].parts as Array<{ type: string; text?: string; toolCallId?: string }>;
    // Step 1 (thinking → commentary → tool), then step 2, then the answer.
    assert.deepStrictEqual(
      parts.map((part) => part.text ?? part.toolCallId ?? part.type),
      [
        'first thought',
        'first commentary',
        'c1',
        'second thought',
        'second commentary',
        'c2',
        'final answer'
      ]
    );
  });

  it('seeds the persisted run duration as message timing metadata', () => {
    const seeds = toSeedMessages([
      {
        id: 'a1',
        role: 'assistant',
        content: 'done',
        createdAt: 't',
        durationMs: 36_400
      } as unknown as AgentMessage,
      {
        id: 'a2',
        role: 'assistant',
        content: 'no duration',
        createdAt: 't'
      } as unknown as AgentMessage
    ]);
    // History keeps "Worked for 36s" after a reload.
    assert.deepStrictEqual(
      (seeds[0] as unknown as { metadata?: { timing?: { totalStreamTime?: number } } }).metadata,
      { timing: { streamStartTime: 0, totalStreamTime: 36_400 } }
    );
    // Rows written before the column existed stay without timing.
    assert.strictEqual((seeds[1] as unknown as { metadata?: unknown }).metadata, undefined);
  });

  it('marks superseded dashboard renders', () => {
    const dsl = { version: '1', title: 'T', sections: [] };
    const seeds = toSeedMessages([
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        createdAt: 't',
        toolCalls: [
          { id: 'old', name: 'render_dashboard', status: 'complete', result: { dsl } },
          { id: 'new', name: 'render_dashboard', status: 'complete', result: { dsl } }
        ]
      } as unknown as AgentMessage
    ]);
    const data = seeds[0].parts as Array<{ type: string; data: { superseded?: boolean } }>;
    assert.strictEqual(data.length, 2);
    assert.strictEqual(data[0].type, 'data-dashboard');
    assert.strictEqual(data[0].data.superseded, true);
    assert.strictEqual(data[1].data.superseded, undefined);
  });
});

describe('live thread message mapping (Dock bridge)', () => {
  it('maps text + reasoning + tool + chart parts', () => {
    const mapped = threadMessagesToAgentMessages([
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'thinking', state: 'done' },
          {
            type: 'dynamic-tool',
            toolName: 'run_select_query',
            toolCallId: 'c1',
            state: 'output-available',
            input: { sql: 'SELECT 1' },
            output: { rows: [], queryId: 'q1' }
          },
          { type: 'text', text: 'answer' },
          { type: 'data', name: 'chart', data: { chartType: 'bar' } }
        ],
        status: { type: 'complete', reason: 'stop' }
      }
    ]);
    assert.strictEqual(mapped.length, 2);
    assert.strictEqual(mapped[0]?.content, 'hi');
    const assistant = mapped[1];
    assert.ok(assistant);
    assert.strictEqual(assistant.content, 'answer');
    assert.strictEqual(assistant.thinking?.length, 1);
    assert.strictEqual(assistant.toolCalls?.length, 1);
    assert.strictEqual(assistant.toolCalls?.[0]?.status, 'complete');
    assert.strictEqual(assistant.chartSpecs?.length, 1);
    assert.strictEqual(assistant.pending, undefined);
  });

  it('maps running and failed states', () => {
    const [running, failed] = threadMessagesToAgentMessages([
      { id: 'a1', role: 'assistant', parts: [], status: { type: 'running' } },
      {
        id: 'a2',
        role: 'assistant',
        parts: [
          {
            type: 'tool-foo',
            toolName: 'foo',
            toolCallId: 'c2',
            state: 'output-error',
            input: {},
            errorText: 'nope'
          }
        ],
        status: { type: 'incomplete', reason: 'error' }
      }
    ]);
    assert.strictEqual(running?.pending, true);
    assert.strictEqual(failed?.error, true);
    assert.strictEqual(failed?.toolCalls?.[0]?.status, 'failed');
  });
});
