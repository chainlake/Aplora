import { describe, expect, test, mock } from 'bun:test';
import { createAiSdkModel } from './model-factory';
import { MockLanguageModelV4 } from 'ai/test';

// Captures how createAiSdkModel constructs the provider per model tier.
const createdProviders: Array<{ options: Record<string, unknown>; kinds: string[] }> = [];
mock.module('@ai-sdk/openai', () => ({
  createOpenAI: (options: Record<string, unknown>) => {
    const entry = { options, kinds: [] as string[] };
    createdProviders.push(entry);
    const stub = () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            totalTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined }
          },
          warnings: []
        })
      });
    return {
      chat: (modelId: string) => {
        entry.kinds.push(`chat:${modelId}`);
        return stub();
      },
      responses: (modelId: string) => {
        entry.kinds.push(`responses:${modelId}`);
        return stub();
      }
    };
  }
}));

const platformEnv = {
  LITELLM_PROXY_URL: 'http://litellm.test:4000/v1',
  LITELLM_MASTER_KEY: 'test-key',
  AGENT_REASONING_EFFORT: 'high'
} as any;

const platformModel = (model: string) =>
  ({
    id: 'm1',
    model,
    provider: 'openai',
    tier: 'platform'
  }) as any;

describe('createAiSdkModel transport selection', () => {
  test('responses-family platform models use the Responses API, not chat', async () => {
    createdProviders.length = 0;
    const ai = await createAiSdkModel(platformEnv, platformModel('gpt-6-luna'), 't1', undefined, undefined, undefined);
    expect(ai.useResponses).toBe(true);
    expect(ai.temperature).toBeUndefined();
    const kinds = createdProviders.flatMap((p) => p.kinds);
    expect(kinds).toEqual(['responses:gpt-6-luna']);
    expect((createdProviders[0]?.options as Record<string, unknown>)?.baseURL).toBe('http://litellm.test:4000/v1');
  });

  test('chat-protocol platform models still use chat completions', async () => {
    createdProviders.length = 0;
    const ai = await createAiSdkModel(platformEnv, platformModel('deepseek-chat'), 't1', undefined, undefined, undefined);
    expect(ai.useResponses).toBe(false);
    expect(ai.temperature).toBe(0);
    const kinds = createdProviders.flatMap((p) => p.kinds);
    expect(kinds).toEqual(['chat:deepseek-chat']);
  });
});
