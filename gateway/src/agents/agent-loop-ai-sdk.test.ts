// Tests for the AI SDK ReAct loop driver (default; sole driver since the
// LangChain retirement). Uses MockLanguageModelV4 — no network, no provider keys.
// Uses MockLanguageModelV4 — no network, no provider keys.

import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';

import {
  generateAiText,
  normalizeActivitySummary,
  runAgentLoopAiSdk,
  summarizeThinkingStep,
  type AiSdkLoopModel
} from './agent-loop-ai-sdk';
import { ReasoningLedger, type AgentThinkingRecord } from './loop-infra';
import type { AgentTool } from './tools';
import type { Env, Identity } from '../types';

function makeEnv(): Env {
  const statement = {
    bind: () => ({
      run: async () => ({}),
      first: async () => null,
      all: async () => ({ results: [] })
    })
  };
  return { DB: { prepare: () => statement, batch: async () => [] } } as unknown as Env;
}

const ctx = { orgId: 'org-1', sub: 'u-1' } as unknown as Identity;

function collectEvents() {
  const events: Record<string, unknown>[] = [];
  return {
    events,
    emit: (data: Record<string, unknown>) => {
      events.push(data);
    }
  };
}

function textStep(text: string, usage = { inputTokens: 10, outputTokens: 5 }): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 't0' },
    { type: 'text-delta', id: 't0', delta: text },
    { type: 'text-end', id: 't0' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: usage.inputTokens, noCache: usage.inputTokens, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: usage.outputTokens, noCache: usage.outputTokens, cacheRead: undefined, cacheWrite: undefined },
        totalTokens: { total: usage.inputTokens + usage.outputTokens }
      }
    }
  ];
}

function toolStep(toolCallId: string, toolName: string, args: Record<string, unknown>): LanguageModelV4StreamPart[] {
  return [
    {
      type: 'tool-call',
      toolCallId,
      toolName,
      input: JSON.stringify(args),
      providerExecuted: false
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
        totalTokens: { total: 13 }
      }
    }
  ];
}

function mockModel(steps: LanguageModelV4StreamPart[][], text = 'Hello there'): AiSdkLoopModel['model'] {
  let index = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream(steps[index++ % steps.length] ?? [])
    }),
    doGenerate: async () => ({
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
        totalTokens: { total: 15, noCache: 15, cacheRead: undefined, cacheWrite: undefined }
      },
      warnings: []
    })
  });
  return model as unknown as AiSdkLoopModel['model'];
}

/**
 * Mirror of the tool wrapper's observer/audit calls: onToolStart/onToolComplete
 * fire around execution, emitting the SSE pair and booking the toolCalls
 * audit row. The loop drivers never emit these themselves (both drivers
 * behave identically here).
 */
function observed(
  emit: (data: Record<string, unknown>) => void,
  toolCalls: Record<string, unknown>[],
  step: { current: number },
  tool: { name: string; execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }
): AgentTool {
  const { name, execute } = tool;
  return {
    name,
    description: `test tool ${name}`,
    category: 'navigation',
    schema: z.object({}),
    execute: async (args: Record<string, unknown>) => {
      emit({ type: 'tool-call', tool: name, args, step: step.current });
      toolCalls.push({ id: crypto.randomUUID(), name, args, status: 'complete' });
      const result = await execute(args);
      emit({ type: 'tool-complete', tool: name, result, step: step.current });
      return result;
    },
    ai: {} as never
  };
}

function baseInput(overrides: Partial<Parameters<typeof runAgentLoopAiSdk>[0]> = {}) {
  const { events, emit } = collectEvents();
  return {
    input: {
      env: makeEnv(),
      ctx,
      toolsByName: new Map<string, AgentTool>(),
      history: [{ role: 'user', content: 'hi' }],
      toolCalls: [] as Record<string, unknown>[],
      thinkings: [] as AgentThinkingRecord[],
      step: { current: 0 },
      emit,
      ledger: new ReasoningLedger(),
      diag: undefined,
      audit: { sessionId: 'thread-1' },
      progress: { steps: 0, inputChars: 0, tools: 0 },
      aiModel: {
        model: mockModel([textStep('Hello there')]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      },
      ...overrides
    },
    events
  };
}

describe('runAgentLoopAiSdk', () => {

  test('streams a text answer with thinking-delta + done parity', async () => {
    const { input, events } = baseInput();
    const { finalAnswer, usages } = await runAgentLoopAiSdk(input);
    expect(finalAnswer).toBe('Hello there');
    expect(usages).toEqual([{ inputTokens: 10, outputTokens: 5, totalTokens: 15 }]);
    const types = events.map((e) => e.type);
    expect(types).not.toContain('error');
    // Like the LangChain driver, the loop returns the final text; the
    // orchestrator emits the single text-delta + done pair.
    expect(events.filter((e) => e.type === 'text-delta')).toHaveLength(0);
  });

  test('executes a tool round trip and emits tool-call/tool-complete', async () => {
    const step = { current: 0 };
    const toolCalls: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const emit = (data: Record<string, unknown>) => {
      events.push(data);
    };
    const fakeTool = observed(emit, toolCalls, step, {
      name: 'get_current_time',
      execute: async () => ({ time: 'noon' })
    });
    const { input } = baseInput({
      emit,
      toolCalls,
      step,
      toolsByName: new Map([['get_current_time', fakeTool]]),
      aiModel: {
        model: mockModel([
          toolStep('call-1', 'get_current_time', {}),
          textStep('It is noon.')
        ]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    const { finalAnswer } = await runAgentLoopAiSdk(input);
    expect(finalAnswer).toBe('It is noon.');
    const types = events.map((e) => e.type);
    expect(types).toContain('tool-call');
    expect(types).toContain('tool-complete');
    const complete = events.find((e) => e.type === 'tool-complete') as { result?: { time?: string } };
    expect(complete?.result?.time).toBe('noon');
    // toolCalls audit rows recorded like the LangChain driver.
    expect(input.toolCalls.length).toBeGreaterThan(0);
  });

  test('generateAiText answers without tools (early-return paths)', async () => {
    const { input } = baseInput({
      aiModel: {
        model: mockModel([textStep('Just ask.')], 'Just ask.'),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    const out = await generateAiText(input.aiModel, [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' }
    ]);
    expect(out.text).toBe('Just ask.');
    expect(out.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });

  test('chat-completions thinking arrives via raw reasoning_content chunks', async () => {
    const { input, events } = baseInput({
      aiModel: {
        model: mockModel([[
          { type: 'raw', rawValue: { choices: [{ delta: { reasoning_content: 'deep thought' } }] } } as never,
          ...textStep('Done.')
        ]]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    const { finalAnswer } = await runAgentLoopAiSdk(input);
    expect(finalAnswer).toBe('Done.');
    const thinking = events.filter((e) => e.type === 'thinking-delta');
    expect(thinking.length).toBe(1);
    expect((thinking[0] as { text?: string }).text).toBe('deep thought');
  });

  test('long thinking rounds get a model summary via thinking-summary delta', async () => {
    const longThinking = `First I need to understand the sales schema before querying anything. `.repeat(6);
    expect(longThinking.length).toBeGreaterThan(120);
    const { input, events } = baseInput({
      aiModel: {
        model: mockModel(
          [
            [
              {
                type: 'raw',
                rawValue: { choices: [{ delta: { reasoning_content: longThinking } }] }
              } as never,
              ...textStep('Done.')
            ]
          ],
          // Mock doGenerate text doubles as the summarizer output.
          'Checking the sales schema first'
        ),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    const { finalAnswer } = await runAgentLoopAiSdk(input);
    expect(finalAnswer).toBe('Done.');
    // thinking-done still carries no summary (immediate emit)…
    expect(events.filter((e) => e.type === 'thinking-done')).toHaveLength(1);
    // …then the async summarizer upgrades the round with a late delta…
    const summaries = events.filter((e) => e.type === 'thinking-summary') as {
      step?: number;
      summary?: string;
    }[];
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.step).toBe(1);
    expect(summaries[0]?.summary).toBe('Checking the sales schema first');
    // …and the persisted record carries only step + summary (never the
    // full thinking text) for thread history.
    expect(input.thinkings).toHaveLength(1);
    expect(input.thinkings[0]).toEqual({ step: 1, summary: 'Checking the sales schema first' });
  });

  test('short thinking skips the summarizer call', async () => {
    const { input, events } = baseInput({
      aiModel: {
        model: mockModel([
          [
            {
              type: 'raw',
              rawValue: { choices: [{ delta: { reasoning_content: 'deep thought' } }] }
            } as never,
            ...textStep('Done.')
          ]
        ]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    await runAgentLoopAiSdk(input);
    expect(events.filter((e) => e.type === 'thinking-summary')).toHaveLength(0);
    // Short thinkings leave no record at all — history shows tools only.
    expect(input.thinkings).toHaveLength(0);
  });

  test('quota exhaustion surfaces quotaExceeded and converges', async () => {
    const step = { current: 0 };
    const toolCalls: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const emit = (data: Record<string, unknown>) => {
      events.push(data);
    };
    const fakeTool = observed(emit, toolCalls, step, {
      name: 'list_tables',
      // Succeeds so the quota ledger engages: step 1 consumes the single
      // navigation call, steps 2-4 are blocked and trip the converge guard.
      execute: async () => ({ ok: true })
    });
    const env = makeEnv();
    // Limit 1 (0 is clamped to the default): first call executes, the next
    // three are blocked and trip the converge guard.
    (env as Record<string, unknown>).AGENT_NAV_TOOL_LIMIT = '1';
    const { input } = baseInput({
      env,
      emit,
      toolCalls,
      step,
      toolsByName: new Map([['list_tables', fakeTool]]),
      aiModel: {
        model: mockModel([toolStep('call-1', 'list_tables', {})]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    await expect(runAgentLoopAiSdk(input)).rejects.toThrow(/quota exhausted/);
    expect(events.some((e) => e.type === 'tool-call' && (e as { quotaExceeded?: boolean }).quotaExceeded === true)).toBe(true);
  });
});

describe('activity title normalization', () => {
  test('drops the subject and planning preamble so the label opens with the action', () => {
    // Live case: the summarizer echoed its "AI agent" framing, so every row
    // read "Agent plans to inspect …" instead of starting with the action.
    expect(normalizeActivitySummary('Agent plans to inspect A0105a.xls schema and sample')).toBe(
      'Inspect A0105a.xls schema and sample'
    );
    expect(normalizeActivitySummary('The agent is going to check the columns')).toBe(
      'Check the columns'
    );
    expect(normalizeActivitySummary('I will build the dashboard')).toBe('Build the dashboard');
    // Already-clean labels stay untouched (only the leading capital is added).
    expect(normalizeActivitySummary('checking the column mapping')).toBe(
      'Checking the column mapping'
    );
    // Quotes / trailing period stripped; empty input yields null.
    expect(normalizeActivitySummary('"Comparing the totals."')).toBe('Comparing the totals');
    expect(normalizeActivitySummary('   ')).toBeNull();
    expect(normalizeActivitySummary('Agent plans to')).toBeNull();
  });

  test('a hanging summarizer fails fast on timeout instead of holding the stream tail', async () => {
    // Live case: a thinking-summary LLM call with no timeout held
    // `await Promise.allSettled(summaryTasks)` for seconds after the answer
    // text was on screen, keeping the console action bar hidden. The model
    // below never answers; the abort signal must settle the call.
    const hanging = new MockLanguageModelV4({
      doGenerate: async ({ abortSignal }) => {
        await new Promise<void>((_, reject) => {
          if (abortSignal?.aborted) reject(new Error('aborted'));
          else
            abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true
            });
        });
        throw new Error('unreachable');
      }
    });
    const longThinking = `Reasoning about ${'the block range and dashboards. '.repeat(20)}`;
    const started = Date.now();
    const summary = await summarizeThinkingStep(
      hanging as unknown as AiSdkLoopModel['model'],
      longThinking,
      'en',
      50
    );
    expect(summary).toBeNull();
    // 50ms timeout must win by a wide margin (generous upper bound so the
    // test never flakes on loaded CI runners).
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('view_image message ordering (F2 post-review)', () => {
  function twoCallStep(): LanguageModelV4StreamPart[] {
    return [
      { type: 'tool-call', toolCallId: 'call-view', toolName: 'view_image', input: JSON.stringify({ fileId: 'f1' }), providerExecuted: false },
      { type: 'tool-call', toolCallId: 'call-read', toolName: 'read_file', input: JSON.stringify({ fileId: 'f1' }), providerExecuted: false },
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
          totalTokens: { total: 13 }
        }
      }
    ];
  }

  test('parallel view_image + read_file: tool results stay contiguous, image user message lands after', async () => {
    const step = { current: 0 };
    const toolCalls: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const emit = (data: Record<string, unknown>) => {
      events.push(data);
    };
    const viewTool = observed(emit, toolCalls, step, {
      name: 'view_image',
      execute: async () => ({
        viewed: true,
        file: { fileId: 'f1', name: 'cat.png' },
        __viewImage: { dataUrl: 'data:image/png;base64,AAA', name: 'cat.png' }
      })
    });
    const readTool = observed(emit, toolCalls, step, {
      name: 'read_file',
      execute: async () => ({ text: 'hello' })
    });
    const { input } = baseInput({
      emit,
      toolCalls,
      step,
      toolsByName: new Map([
        ['view_image', viewTool],
        ['read_file', readTool]
      ]),
      aiModel: {
        model: mockModel([twoCallStep(), textStep('A cat.')]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    const { finalAnswer } = await runAgentLoopAiSdk(input);
    expect(finalAnswer).toBe('A cat.');
    const roles = (input.history as { role: string; content: unknown }[]).map((m) => m.role);
    // user, assistant(tool calls), tool, tool, user(image)
    expect(roles).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    const assistant = input.history[1] as { content: { type: string; toolName?: string }[] };
    expect(assistant.content.filter((p) => p.type === 'tool-call').map((p) => p.toolName)).toEqual(['view_image', 'read_file']);
    // Payload stripped from persisted tool-result JSON.
    const toolMsg = input.history[2] as { content: { output: { value: string } }[] };
    expect(toolMsg.content[0]!.output.value).not.toContain('__viewImage');
    expect(toolMsg.content[0]!.output.value).toContain('cat.png');
    // Image user message carries pixels, after both tool results.
    const imageMsg = input.history[4] as { content: { type: string; image?: string }[] };
    expect(imageMsg.content.some((p) => p.type === 'image' && p.image === 'data:image/png;base64,AAA')).toBe(true);
  });

  test('single view_image keeps the existing message shape (regression)', async () => {
    const step = { current: 0 };
    const toolCalls: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const emit = (data: Record<string, unknown>) => {
      events.push(data);
    };
    const viewTool = observed(emit, toolCalls, step, {
      name: 'view_image',
      execute: async () => ({
        viewed: true,
        file: { fileId: 'f1', name: 'cat.png' },
        __viewImage: { dataUrl: 'data:image/png;base64,AAA', name: 'cat.png' }
      })
    });
    const { input } = baseInput({
      emit,
      toolCalls,
      step,
      toolsByName: new Map([['view_image', viewTool]]),
      aiModel: {
        model: mockModel([
          [
            { type: 'tool-call', toolCallId: 'call-view', toolName: 'view_image', input: JSON.stringify({ fileId: 'f1' }), providerExecuted: false },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
                totalTokens: { total: 13 }
              }
            }
          ],
          textStep('A cat.')
        ]),
        temperature: 0,
        maxOutputTokens: 16384,
        useResponses: false
      }
    });
    await runAgentLoopAiSdk(input);
    const roles = (input.history as { role: string }[]).map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'user']);
  });
});

describe('provider throttling retries', () => {
  function throttledOnceModel(steps: LanguageModelV4StreamPart[][]): { model: AiSdkLoopModel['model']; calls: () => number } {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('Upstream request failed: [prefill_cap_refused] the cell is at capacity'), { status: 429 });
        return { stream: convertArrayToReadableStream(steps[0] ?? []) };
      },
      doGenerate: async () => {
        throw new Error('doGenerate must not be called');
      }
    });
    return { model: model as unknown as AiSdkLoopModel['model'], calls: () => calls };
  }

  test('retries a throttled step with no output and recovers', async () => {
    const { model, calls } = throttledOnceModel([textStep('Recovered.')]);
    const { input, events } = baseInput({
      retryDelaysMs: [1, 1],
      aiModel: { model, temperature: 0, maxOutputTokens: 16384, useResponses: false }
    });
    const { finalAnswer } = await runAgentLoopAiSdk(input);
    expect(finalAnswer).toBe('Recovered.');
    expect(calls()).toBe(2);
    expect(events.some((e) => e.type === 'status' && String((e as { status?: unknown }).status).includes('throttled'))).toBe(true);
  });

  test('does not retry after partial output was already emitted', async () => {
    let calls = 0;
    let errored = false;
    const partialThenError = new ReadableStream<LanguageModelV4StreamPart>({
      pull(controller) {
        if (!errored) {
          errored = true;
          controller.enqueue({ type: 'text-start', id: 't0' });
          controller.enqueue({ type: 'text-delta', id: 't0', delta: 'partial' });
          return;
        }
        controller.error(Object.assign(new Error('RateLimitError: throttled'), { status: 429 }));
      }
    });
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        if (calls === 1) return { stream: partialThenError };
        return { stream: convertArrayToReadableStream(textStep('Must not reach here.')) };
      },
      doGenerate: async () => {
        throw new Error('doGenerate must not be called');
      }
    });
    const { input, events } = baseInput({
      retryDelaysMs: [1, 1],
      aiModel: { model: model as unknown as AiSdkLoopModel['model'], temperature: 0, maxOutputTokens: 16384, useResponses: false }
    });
    await expect(runAgentLoopAiSdk(input)).rejects.toThrow('throttled');
    expect(calls).toBe(1);
    expect(events.some((e) => e.type === 'status' && String((e as { status?: unknown }).status).includes('throttled'))).toBe(false);
  });

  test('non-retryable errors never retry', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        throw Object.assign(new Error('Invalid model name'), { status: 400 });
      },
      doGenerate: async () => {
        throw new Error('doGenerate must not be called');
      }
    });
    const { input } = baseInput({
      retryDelaysMs: [1, 1],
      aiModel: { model: model as unknown as AiSdkLoopModel['model'], temperature: 0, maxOutputTokens: 16384, useResponses: false }
    });
    await expect(runAgentLoopAiSdk(input)).rejects.toThrow('Invalid model name');
    expect(calls).toBe(1);
  });
});
