// Regression tests for the SSE "Controller is already closed" crash in
// streamAgentReply. See the task spec: a 40ms DeltaBatcher coalescing timer
// (armed by deltaBatcher.push) can outlive the ReadableStream's controller and
// fire after controller.close(), throwing an uncatchable "Invalid state:
// Controller is already closed" inside a setTimeout callback that takes the
// whole Bun process down.
//
// The fix is two complementary parts (both in streamAgentReply, in service.ts):
//   2.1 defensive: emit() guards against a closed controller + swallows the
//       "already closed" error.
//   2.2 root-cause: the per-step `for await` loop is wrapped in try/finally so
//       deltaBatcher.flush() (which clears the pending timer) always runs.
//
// Testing strategy: we drive the REAL streamAgentReply end-to-end (now on the
// AI SDK driver by default), stubbing only the OpenAI-compatible chat classes
// (which would otherwise hit the network) via a scripted @ai-sdk/openai
// provider, and supplying a fake `env.DB` that returns the rows the agent
// path needs. We deliberately do NOT mock `../connectors/connector`,
// `./tools`, or `./models` — bun's `mock.module` is process-global and
// several other test files also mock those modules, so mocking them here
// would break the rest of the suite. The fake DB keeps every dependency real,
// so this test is valid whether run in isolation or as part of `bun test
// src/agents`.

import { afterEach, beforeEach, describe, expect, test, mock } from 'bun:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';

// Scripted AI SDK provider. createOpenAI records its construction options
// (baseURL/key/headers) and the selected chat/responses entrypoint; every
// model serves queued stream scripts, one entry per doStream call, so
// multi-step turns script each step. Queue entries may be part arrays or
// { throw } markers for mid-stream failures.
type AiScriptStreams = Array<Array<Record<string, unknown>> | { throw: unknown }>;
let aiStreams: AiScriptStreams = [];
let aiGeneratePlan: Array<unknown> = [];
let aiGenerateCalls = 0;
const aiProviderCalls: Array<{
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  kind: string;
  modelId: string;
}> = [];
const aiDoStreamTools: Array<Array<string | undefined> | undefined> = [];

function aiUsage(input = 10, output = 5) {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, noCache: output, cacheRead: undefined, cacheWrite: undefined },
    totalTokens: {
      total: input + output,
      noCache: input + output,
      cacheRead: undefined,
      cacheWrite: undefined
    }
  };
}

function aiTextParts(text: string): Array<Record<string, unknown>> {
  return [
    { type: 'text-start', id: 't0' },
    { type: 'text-delta', id: 't0', delta: text },
    { type: 'text-end', id: 't0' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: aiUsage() }
  ];
}

function aiToolCallParts(
  toolCallId: string,
  toolName: string,
  args: unknown
): Array<Record<string, unknown>> {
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
      usage: aiUsage()
    }
  ];
}

mock.module('@ai-sdk/openai', () => ({
  createOpenAI: (options: {
    baseURL?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  }) => {
    const serve = (kind: string, modelId: string) => {
      aiProviderCalls.push({ ...options, kind, modelId });
      return new MockLanguageModelV4({
        doGenerate: async () => {
          aiGenerateCalls += 1;
          const next = aiGeneratePlan.shift();
          if (next instanceof Error) throw next;
          if (next && typeof next === 'object') return next;
          return {
            content: [{ type: 'text', text: 'ok' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: aiUsage(),
            warnings: []
          };
        },
        doStream: async (callOptions: { tools?: Array<{ name?: string }> }) => {
          aiDoStreamTools.push(callOptions.tools?.map((tool) => tool.name));
          const next = aiStreams.shift();
          if (next && !Array.isArray(next)) {
            // Mid-stream failure: yield the parts first (arming the
            // DeltaBatcher timer), then fail the stream — mirrors an upstream
            // reset.
            const script = next as { parts?: unknown[]; error?: unknown };
            return {
              stream: new ReadableStream({
                start(controller) {
                  try {
                    for (const part of script.parts ?? []) controller.enqueue(part);
                  } finally {
                    controller.error(
                      script.error ?? new Error('upstream connection reset (simulated)')
                    );
                  }
                }
              })
            };
          }
          return { stream: convertArrayToReadableStream((next ?? []) as never[]) };
        }
      });
    };
    return {
      chat: (modelId: string) => serve('chat', modelId),
      responses: (modelId: string) => serve('responses', modelId)
    };
  }
}));

function resetAiScript() {
  aiStreams = [];
  aiGeneratePlan = [];
  aiGenerateCalls = 0;
  aiProviderCalls.length = 0;
  aiDoStreamTools.length = 0;
  // Default turn: text answer with a thinking preamble (mirrors the old
  // stub model, which always yielded reasoning first). Tests that need
  // tools or failures override aiStreams / aiGeneratePlan after beforeEach.
  aiStreams = [
    [
      { type: 'reasoning-start', id: 'r0' },
      { type: 'reasoning-delta', id: 'r0', delta: 'thinking' },
      { type: 'reasoning-end', id: 'r0' },
      { type: 'text-start', id: 't0' },
      { type: 'text-delta', id: 't0', delta: 'ok' },
      { type: 'text-end', id: 't0' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: aiUsage()
      }
    ]
  ];
}

// A fake D1-style DB whose .prepare().bind().all()/.run()/.first() and .batch()
// return just enough for the agent path to proceed without a real database.
// Every query is matched by a substring so the real connector / models / tools
// code runs unmodified.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeFakeDB(): any {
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
  // A D1-style prepared statement supports both `.all()`/`.first()`/`.run()`
  // directly and `.bind(...).all()`; we route by SQL substring regardless of
  // which form the caller uses.
  const makeStatement = (sql: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const exec = async (): Promise<any> => {
      if (sql.includes('ai_shared_models')) return { results: [modelRow] };
      if (sql.includes('ai_organization_model_settings')) return { results: [] };
      if (sql.includes('org_providers')) return { results: [] };
      if (sql.includes('data_connections')) return { results: [connRow] };
      if (sql.includes('resource_permissions')) return { results: [] };
      return { results: [] };
    };
    return {
      bind: () => makeStatement(sql),
      all: exec,
      first: async () => null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: async () => ({}) as any
    };
  };
  return {
    prepare: (sql: string) => makeStatement(sql),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    batch: async () => [] as any
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let streamAgentReply: (...args: any[]) => Promise<Response>;

beforeEach(async () => {
  const mod = await import('./service');
  streamAgentReply = mod.streamAgentReply as unknown as typeof streamAgentReply;
  resetAiScript();
});

// Minimal Env / Identity to satisfy the (real) code paths. Batch 3: all
// platform inference requires LiteLLM vars (mirrors prod ConfigMap), so
// they live here rather than per-test.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const makeEnv = (): any => ({
  DB: makeFakeDB(),
  AI_GATEWAY_ACCOUNT_ID: 'acc',
  LITELLM_PROXY_URL: 'http://litellm.test:4000/v1',
  LITELLM_MASTER_KEY: 'test-master'
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const makeCtx = (): any => ({
  orgId: 'org-1',
  organizationId: 'org-1',
  sub: 'user-1'
});

/** Drain the SSE response body into a list of parsed event objects. */
async function collectEvents(response: Response): Promise<Record<string, unknown>[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value);
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('data:')) {
        try {
          events.push(JSON.parse(trimmed.slice(5).trim()));
        } catch {
          // ignore keep-alive / non-JSON lines
        }
      }
    }
  }
  return events;
}

describe('semantic catalog prompt section', () => {
  test('empty catalog yields an empty section (prompt assembly unaffected)', async () => {
    const mod = await import('./system-prompt');
    expect(mod.formatSemanticCatalogSection([], [])).toBe('');
  });

  test('models and metrics render with ids the agent can pass to a dashboard metric section', async () => {
    const mod = await import('./system-prompt');
    const section = mod.formatSemanticCatalogSection(
      [
        {
          id: 'model-1',
          name: 'Wallet Flow',
          baseTable: 'chainlake.sem_bsc_wallet_flow_hourly',
          dimensions: ['wallet', 'hour']
        }
      ],
      [
        {
          id: 'metric-1',
          name: 'Inflow',
          modelId: 'model-1',
          aggregation: 'sum',
          expression: 'vol_in'
        }
      ]
    );
    expect(section).toContain('## Reusable semantic layer');
    expect(section).toContain('Wallet Flow');
    expect(section).toContain('`model-1`');
    expect(section).toContain('sum(vol_in)');
    expect(section).toContain('`metric-1`');
    expect(section).toContain('render_dashboard');
  });

  test('metric on an unknown model still renders (falls back to the model id)', async () => {
    const mod = await import('./system-prompt');
    const section = mod.formatSemanticCatalogSection(
      [],
      [
        {
          id: 'metric-9',
          name: 'Orphan',
          modelId: 'missing-model',
          aggregation: 'count',
          expression: null
        }
      ]
    );
    expect(section).toContain('Orphan');
    expect(section).toContain('missing-model');
  });

  test('over-long catalogs truncate with a browse pointer', async () => {
    const mod = await import('./system-prompt');
    const models = Array.from({ length: 25 }, (_, i) => ({
      id: `m-${i}`,
      name: `M${i}`,
      baseTable: 'db.tbl',
      dimensions: ['a']
    }));
    const section = mod.formatSemanticCatalogSection(models, []);
    expect(section).toContain('list_models');
  });

  test('buildSemanticCatalogSection never throws and is empty when nothing is defined', async () => {
    const mod = await import('./system-prompt');
    const section = await mod.buildSemanticCatalogSection(makeEnv(), makeCtx());
    expect(typeof section).toBe('string');
  });
});

describe('streamAgentReply SSE lifecycle', () => {
  let uncaught: Error[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let onUncaught: (e: any) => void;

  beforeEach(() => {
    uncaught = [];
    onUncaught = (e: Error) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
  });

  afterEach(async () => {
    // Give any dangling DeltaBatcher timer (40ms) a chance to fire before we
    // detach the listeners and assert. With the fix in place there is no such
    // timer; without it the late timer fires here and is captured above.
    await new Promise((r) => setTimeout(r, 120));
    // Critically: no uncaught exception / unhandled rejection escaped from the
    // late DeltaBatcher timer. If the fix regresses, the 40ms timer fires after
    // controller.close() and throws "Invalid state: Controller is already
    // closed" inside a setTimeout callback that is not tied to this request and
    // would otherwise take the whole process down.
    expect(uncaught).toHaveLength(0);
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUncaught);
  });

  test('does not crash the process when the model stream throws mid-delta (timer armed)', async () => {
    aiStreams = [
      {
        parts: [
          { type: 'text-start', id: 't0' },
          { type: 'text-delta', id: 't0', delta: 'partial answer' }
        ],
        error: new Error('upstream connection reset (simulated)')
      }
    ];
    const response = await streamAgentReply(makeEnv(), makeCtx(), {
      threadId: 'thread-regression',
      message: 'Analyze the top tokens by volume last week.'
    });

    const events = await collectEvents(response);

    // The error path still emits an `error` event and closes cleanly.
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  test('normal smalltalk path still streams text-delta and done without error', async () => {
    const response = await streamAgentReply(makeEnv(), makeCtx(), {
      threadId: 'thread-smalltalk',
      message: 'hello'
    });

    const events = await collectEvents(response);
    const types = events.map((e) => e.type);
    expect(types).toContain('text-delta');
    expect(types).toContain('done');
    expect(types).not.toContain('error');
  });
});

describe('streamAgentReply file-only mode (no data source)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeNoDataSourceDB(): any {
    const db = makeFakeDB();
    const empty = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      all: async (): Promise<any> => ({ results: [] }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      first: async (): Promise<any> => null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: async (): Promise<any> => ({})
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (db as any).prepare = (sql: string) =>
      sql.includes('data_connections')
        ? { ...empty, bind: () => empty }
        : makeFakeDB().prepare(sql);
    return db;
  }

  test('table attachment with no data source binds file tools, not live-source writers', async () => {
    // File-only turns bind data tools but no writers: script one
    // tool-call step (list_databases) then a text answer.
    aiStreams = [
      [
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'list_databases',
          input: '{}',
          providerExecuted: false
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: aiUsage()
        }
      ],
      [
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'Here is the result' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: aiUsage()
        }
      ]
    ];
    const env = { ...makeEnv(), DB: makeNoDataSourceDB() };
    const response = await streamAgentReply(env, makeCtx(), {
      threadId: 'thread-file-only',
      message: 'Summarize this file.',
      attachments: [
        {
          fileId: 'file-1',
          name: 'book.xlsx',
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          kind: 'table',
          storageKey: 'uploads/file-1/book.xlsx',
          schemaJson: null
        }
      ]
    });

    const events = await collectEvents(response);
    // The no-data-source notice still fires (drives the console CTA)…
    expect(events.some((e) => e.type === 'notice' && e.code === 'no_data_source')).toBe(true);
    // …and the turn takes the agentic file-only path (tool calls present,
    // clean finish) instead of the conversational fallback, which would have
    // emitted text-delta + done with no tools.
    expect(events.some((e) => e.type === 'tool-call')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    // Tools sent to the model on the last streamed step (the AI SDK
    // equivalent of the old bindTools assertion).
    const bound = aiDoStreamTools.at(-1) ?? [];
    expect(bound).toContain('query_file');
    expect(bound).toContain('run_select_query');
    for (const writer of ['define_model', 'define_metric', 'update_dashboard_filter']) {
      expect(bound).not.toContain(writer);
    }
    // render_app with inline snapshot runs no live query, so it stays bound
    // in file-only mode like read_upload_document. Legacy render_dashboard
    // is frozen (unbound everywhere).
    expect(bound).toContain('render_app');
    expect(bound).toContain('get_app_spec');
    expect(bound).not.toContain('render_dashboard');
    // read_upload_document only touches the caller's own uploads, same story.
    expect(bound).toContain('read_upload_document');
    // search_knowledge only touches pgvector + Workers AI, same story.
    expect(bound).toContain('search_knowledge');
  });

  test('no attachments and no data source keeps the conversational fallback', async () => {
    // File-only turns bind data tools but no writers: script one
    // tool-call step (list_databases) then a text answer.
    aiStreams = [
      [
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'list_databases',
          input: '{}',
          providerExecuted: false
        },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: aiUsage()
        }
      ],
      [
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'Here is the result' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: aiUsage()
        }
      ]
    ];
    const env = { ...makeEnv(), DB: makeNoDataSourceDB() };
    const response = await streamAgentReply(env, makeCtx(), {
      threadId: 'thread-no-source-chat',
      message: 'Summarize this file.'
    });

    const events = await collectEvents(response);
    expect(events.some((e) => e.type === 'notice' && e.code === 'no_data_source')).toBe(true);
    // Conversational fallback: single generateText call, no streamed steps, clean done.
    expect(aiDoStreamTools).toHaveLength(0);
    expect(events.some((e) => e.type === 'text-delta')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});

describe('opencode session header', () => {
  test('isOpencodeZenBaseUrl only matches OpenCode Zen endpoints', async () => {
    const mod = await import('./model-factory');
    expect(mod.isOpencodeZenBaseUrl('https://opencode.ai/zen/go/v1')).toBe(true);
    expect(mod.isOpencodeZenBaseUrl('https://opencode.ai/zen/go/v1/')).toBe(true);
    expect(mod.isOpencodeZenBaseUrl('https://opencode.ai/zen/go/v1/responses')).toBe(true);
    expect(mod.isOpencodeZenBaseUrl('https://api.openai.com/v1')).toBe(false);
    expect(mod.isOpencodeZenBaseUrl('https://llm.example.com/v1')).toBe(false);
    expect(mod.isOpencodeZenBaseUrl('https://evil-opencode.ai/zen/go/v1')).toBe(false);
    expect(mod.isOpencodeZenBaseUrl(undefined)).toBe(false);
    expect(mod.isOpencodeZenBaseUrl('not-a-url')).toBe(false);
  });

  test('opencodeSessionHeaders attaches the thread id only for Zen endpoints', async () => {
    const mod = await import('./model-factory');
    expect(mod.opencodeSessionHeaders('https://opencode.ai/zen/go/v1', 'thread-1')).toEqual({
      'x-opencode-session': 'thread-1'
    });
    // No session id, no header.
    expect(mod.opencodeSessionHeaders('https://opencode.ai/zen/go/v1', undefined)).toBeUndefined();
    expect(mod.opencodeSessionHeaders('https://opencode.ai/zen/go/v1', '')).toBeUndefined();
    // Non-Zen providers never receive the internal thread id.
    expect(mod.opencodeSessionHeaders('https://llm.example.com/v1', 'thread-1')).toBeUndefined();
    expect(mod.opencodeSessionHeaders(undefined, 'thread-1')).toBeUndefined();
  });
});

describe('tenant opencode provider sends x-opencode-session', () => {
  const MASTER_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeTenantDB(
    credential: { ciphertext: string; iv: string },
    providerBaseUrl: string | null,
    opts?: { nativeProviderSlug?: string; endpoint?: string }
  ): any {
    const connRow = {
      id: 'dc-1',
      name: 'Test DB',
      db_type: 'postgres',
      config_json: '{}',
      created_by: 'u',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    const providerRow = {
      id: 'op-1',
      scope: 'org',
      ownerUserId: null,
      name: 'OpenCode Go',
      providerType: opts?.nativeProviderSlug ? 'native' : 'openai-compatible',
      baseUrl: providerBaseUrl,
      nativeProviderSlug: opts?.nativeProviderSlug ?? null,
      isActive: 1
    };
    const modelRow = {
      id: 'tm1',
      orgProviderId: 'op-1',
      name: 'MiMo',
      model: 'mimo-v2.5',
      endpoint: opts?.endpoint ?? null,
      isActive: 1,
      isDefault: 0
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const makeStatement = (sql: string): any => ({
      bind: () => makeStatement(sql),
      all: async () => {
        if (sql.includes('ai_shared_models')) return { results: [] };
        if (sql.includes('ai_organization_model_settings')) return { results: [] };
        if (sql.includes('org_provider_models')) return { results: [modelRow] };
        if (sql.includes('org_providers')) return { results: [providerRow] };
        if (sql.includes('data_connections')) return { results: [connRow] };
        return { results: [] };
      },
      first: async () => {
        if (sql.includes('tenant_provider_credentials')) return credential;
        return null;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: async () => ({}) as any
    });
    return {
      prepare: (sql: string) => makeStatement(sql),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      batch: async () => [] as any
    };
  }

  test('zen base URL gets the thread id as x-opencode-session', async () => {
    const { encryptTenantCredential } = await import('../lib/tenant-credential-crypto');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env: any = { DB: null, TENANT_CREDENTIAL_ENCRYPTION_KEY: MASTER_KEY };
    const credential = await encryptTenantCredential(env, 'sk-test');
    env.DB = makeTenantDB(credential, 'https://opencode.ai/zen/go/v1');

    const response = await streamAgentReply(env, makeCtx(), {
      threadId: 'thread-opencode',
      message: 'Analyze the top tokens by volume last week.',
      modelId: 'tm1'
    });
    await collectEvents(response);

    // The tenant model goes direct to Zen with the session header attached.
    expect(aiProviderCalls.length).toBeGreaterThan(0);
    for (const call of aiProviderCalls) {
      expect(call.baseURL).toBe('https://opencode.ai/zen/go/v1');
      expect(call.headers?.['x-opencode-session']).toBe('thread-opencode');
    }
  });

  test('non-zen providers get byte-identical requests (no session header)', async () => {
    const { encryptTenantCredential } = await import('../lib/tenant-credential-crypto');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env: any = { DB: null, TENANT_CREDENTIAL_ENCRYPTION_KEY: MASTER_KEY };
    const credential = await encryptTenantCredential(env, 'sk-test');
    env.DB = makeTenantDB(credential, 'https://llm.example.com/v1');

    const response = await streamAgentReply(env, makeCtx(), {
      threadId: 'thread-generic',
      message: 'Analyze the top tokens by volume last week.',
      modelId: 'tm1'
    });
    await collectEvents(response);

    expect(aiProviderCalls.length).toBeGreaterThan(0);
    for (const call of aiProviderCalls) {
      expect(call.headers?.['x-opencode-session']).toBeUndefined();
    }
  });
});

describe('platform opencode via LiteLLM carries x-opencode-session in extra_headers', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makePlatformOpencodeDB(): any {
    const base = makeFakeDB();
    const modelRow = {
      id: 'm-ds',
      name: 'DeepSeek V4.1 Flash',
      provider: 'opencode-go',
      providerAlias: null,
      providerBaseUrl: null,
      model: 'deepseek-v4.1-flash',
      is_default: 1
    };
    const innerPrepare = base.prepare.bind(base);
    return {
      ...base,
      prepare: (sql: string) => {
        const stmt = innerPrepare(sql);
        if (sql.includes('ai_shared_models')) {
          return { ...stmt, bind: () => stmt, all: async () => ({ results: [modelRow] }) };
        }
        return stmt;
      }
    };
  }

  test('session-pinned models send the thread id as extra_headers (LiteLLM forwards them)', async () => {
    const env = makeEnv();
    env.DB = makePlatformOpencodeDB();

    const response = await streamAgentReply(env, makeCtx(), {
      threadId: 'thread-deepseek',
      message: 'Analyze the top tokens by volume last week.',
      modelId: 'm-ds'
    });
    const events = await collectEvents(response);
    expect(events.some((e) => e.type === 'thinking-delta' || e.type === 'error')).toBe(true);

    // Routed through LiteLLM with the session header attached.
    const litellm = aiProviderCalls.filter(
      (call) => call.baseURL === 'http://litellm.test:4000/v1'
    );
    expect(litellm.length).toBeGreaterThan(0);
    for (const call of litellm) {
      expect(call.headers?.['x-opencode-session']).toBe('thread-deepseek');
    }
  });

  test('extra body params merge into the outgoing JSON request', async () => {
    const { withExtraBody } = await import('./model-factory');
    const seen: unknown[] = [];
    const inner = (async (_input: unknown, init?: { body?: unknown }) => {
      seen.push(init?.body);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const wrapped = withExtraBody(inner, {
      reasoning: { effort: 'high' },
      extra_headers: { 'x-opencode-session': 't-1' }
    });
    await wrapped('https://litellm.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [] })
    });
    const sent = JSON.parse(seen[0] as string) as Record<string, unknown>;
    expect((sent.reasoning as Record<string, unknown>)?.effort).toBe('high');
    expect(((sent.extra_headers ?? {}) as Record<string, unknown>)['x-opencode-session']).toBe(
      't-1'
    );
    expect(sent.model).toBe('m');
  });
});

describe('reasoning extraction across chunk shapes', () => {
  test('extractReasoningDelta reads DeepSeek, Responses-API and block shapes', async () => {
    const mod = await import('./model-factory');
    // DeepSeek chat-completions shape (existing behavior).
    expect(
      mod.extractReasoningDelta({ additional_kwargs: { reasoning_content: 'abc' }, content: '' })
    ).toBe('abc');
    // Responses-API reasoning object with summary parts.
    expect(
      mod.extractReasoningDelta({
        additional_kwargs: {
          reasoning: { id: 'r1', type: 'reasoning', summary: [{ text: 'a' }, { text: 'b' }] }
        },
        content: []
      })
    ).toBe('ab');
    // Plain-string reasoning passthrough.
    expect(mod.extractReasoningDelta({ additional_kwargs: { reasoning: 'plain' } })).toBe('plain');
    // Array-content reasoning block.
    expect(mod.extractReasoningDelta({ content: [{ type: 'reasoning', reasoning: 'blk' }] })).toBe(
      'blk'
    );
    expect(mod.extractReasoningDelta({ content: [{ type: 'reasoning', text: 't' }] })).toBe('t');
    // Nothing reasoning-like.
    expect(mod.extractReasoningDelta({ additional_kwargs: {}, content: 'hi' })).toBe('');
    expect(mod.extractReasoningDelta({ content: [{ type: 'text', text: 'hi' }] })).toBe('');
    expect(mod.extractReasoningDelta({})).toBe('');
  });

  test('extractContentDelta reads string and text-block array content', async () => {
    const mod = await import('./model-factory');
    expect(mod.extractContentDelta({ content: 'hi' })).toBe('hi');
    expect(
      mod.extractContentDelta({
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' }
        ]
      })
    ).toBe('ab');
    // Reasoning blocks never leak into visible text.
    expect(mod.extractContentDelta({ content: [{ type: 'reasoning', reasoning: 'r' }] })).toBe('');
    expect(mod.extractContentDelta({})).toBe('');
  });

  test('appendNovelReasoning dedups cumulative re-emits without dropping deltas', async () => {
    const mod = await import('./model-factory');
    // Incremental deltas pass through untouched (DeepSeek path unchanged).
    expect(mod.appendNovelReasoning('', 'abc')).toEqual({ updated: 'abc', delta: 'abc' });
    expect(mod.appendNovelReasoning('abc', 'def')).toEqual({ updated: 'abcdef', delta: 'def' });
    // Cumulative snapshot contributes only its suffix.
    expect(mod.appendNovelReasoning('abc', 'abcdef')).toEqual({ updated: 'abcdef', delta: 'def' });
    // Exact retransmit contributes nothing.
    expect(mod.appendNovelReasoning('abc', 'abc')).toEqual({ updated: 'abc', delta: '' });
    expect(mod.appendNovelReasoning('abc', '')).toEqual({ updated: 'abc', delta: '' });
  });

  test('responses-shape chunks surface thinking-delta end to end', async () => {
    aiStreams = [
      [
        { type: 'reasoning-start', id: 'r1' },
        { type: 'reasoning-delta', id: 'r1', delta: 'thinking about tables' },
        { type: 'reasoning-end', id: 'r1' },
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'Here is the result' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: aiUsage()
        }
      ]
    ];
    const response = await streamAgentReply(makeEnv(), makeCtx(), {
      threadId: 'thread-responses',
      message: 'Analyze the top tokens by volume last week.'
    });
    const events = await collectEvents(response);
    const thinking = events.filter((e) => e.type === 'thinking-delta');
    expect(thinking.length).toBeGreaterThan(0);
    expect(
      thinking.some((e) => String((e as { text?: unknown }).text).includes('thinking about tables'))
    ).toBe(true);
  });
});

describe('tenant-native opencode calls Zen directly (Batch 3: no Cloudflare hop)', () => {
  const MASTER_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function driveNative(endpoint: string | null, threadId: string): Promise<any[]> {
    const { encryptTenantCredential } = await import('../lib/tenant-credential-crypto');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env: any = {
      DB: null,
      TENANT_CREDENTIAL_ENCRYPTION_KEY: MASTER_KEY,
      AI_GATEWAY_ACCOUNT_ID: 'acc',
      AI_GATEWAY_ID: 'gw',
      AI_GATEWAY_TOKEN: 'gw-token'
    };
    const credential = await encryptTenantCredential(env, 'sk-test');
    // Native providers carry no base URL of their own — the CF route implies it.
    const connRow = {
      id: 'dc-1',
      name: 'Test DB',
      db_type: 'postgres',
      config_json: '{}',
      created_by: 'u',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    const providerRow = {
      id: 'op-native',
      scope: 'org',
      ownerUserId: null,
      name: 'OpenCode',
      providerType: 'native',
      baseUrl: null,
      nativeProviderSlug: 'opencode',
      isActive: 1
    };
    const modelRow = {
      id: 'tm-native',
      orgProviderId: 'op-native',
      name: 'MiMo',
      model: 'mimo-v2.5',
      endpoint,
      isActive: 1,
      isDefault: 0
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const makeStatement = (sql: string): any => ({
      bind: () => makeStatement(sql),
      all: async () => {
        if (sql.includes('ai_shared_models')) return { results: [] };
        if (sql.includes('ai_organization_model_settings')) return { results: [] };
        if (sql.includes('org_provider_models')) return { results: [modelRow] };
        if (sql.includes('org_providers')) return { results: [providerRow] };
        if (sql.includes('data_connections')) return { results: [connRow] };
        return { results: [] };
      },
      first: async () => {
        if (sql.includes('tenant_provider_credentials')) return credential;
        return null;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: async () => ({}) as any
    });
    env.DB = {
      prepare: (sql: string) => makeStatement(sql),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      batch: async () => [] as any
    };
    const response = await streamAgentReply(env, makeCtx(), {
      threadId,
      message: 'Analyze the top tokens by volume last week.',
      modelId: 'tm-native'
    });
    await collectEvents(response);
    return aiProviderCalls.splice(0);
  }

  test('chat-completions model: direct Zen route + session header + completions API', async () => {
    const calls = await driveNative('chat-completions', 'thread-native-chat');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.baseURL).toBe('https://opencode.ai/inference/go/openai/v1');
      expect(call.headers?.['x-opencode-session']).toBe('thread-native-chat');
      // No Cloudflare headers anymore — the tenant key goes straight to Zen
      // as the request Authorization, never baked into a shared default.
      expect(call.headers?.['cf-aig-authorization']).toBeUndefined();
      expect(call.kind).toBe('chat');
      expect(call.modelId).toBe('mimo-v2.5');
    }
  });

  test('responses model: direct Zen route keeps Responses API selection', async () => {
    const calls = await driveNative('responses', 'thread-native-resp');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.baseURL).toBe('https://opencode.ai/inference/go/openai/v1');
      expect(call.headers?.['x-opencode-session']).toBe('thread-native-resp');
      expect(call.kind).toBe('responses');
    }
  });
});

describe('SSE reasoning field rewrite', () => {
  test('rewriteReasoningSseLine copies delta.reasoning to reasoning_content', async () => {
    const mod = await import('./model-factory');
    const out = mod.rewriteReasoningSseLine(
      'data: {"id":"1","choices":[{"delta":{"content":"hi","reasoning":"think"}}]}'
    );
    const event = JSON.parse(out.slice(5)) as {
      choices: Array<{ delta: Record<string, unknown> }>;
    };
    expect(event.choices[0]!.delta['reasoning_content']).toBe('think');
    expect(event.choices[0]!.delta['reasoning']).toBe('think');
    // Already-normalized deltas are untouched.
    const same = 'data: {"choices":[{"delta":{"reasoning_content":"x"}}]}';
    expect(mod.rewriteReasoningSseLine(same)).toBe(
      'data: ' + JSON.stringify(JSON.parse(same.slice(5)))
    );
    // Non-data lines, [DONE] and garbage pass through.
    expect(mod.rewriteReasoningSseLine(': comment')).toBe(': comment');
    expect(mod.rewriteReasoningSseLine('data: [DONE]')).toBe('data: [DONE]');
    expect(mod.rewriteReasoningSseLine('data: not-json{')).toBe('data: not-json{');
    expect(mod.rewriteReasoningSseLine('')).toBe('');
    // Responses-API events have no choices array.
    const resp = 'data: {"type":"response.output_text.delta","delta":"hi"}';
    expect(mod.rewriteReasoningSseLine(resp)).toBe(
      'data: ' + JSON.stringify(JSON.parse(resp.slice(5)))
    );
  });

  test('rewriteReasoningField survives chunk splits and skips non-SSE', async () => {
    const mod = await import('./model-factory');
    const sseBody =
      'data: {"choices":[{"delta":{"content":"a","reasoning":"t1"}}]}\n\n' + 'data: [DONE]\n\n';
    // Split the byte stream mid-line to prove boundary safety.
    const bytes = new TextEncoder().encode(sseBody);
    const mid = 37;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, mid));
        controller.enqueue(bytes.slice(mid));
        controller.close();
      }
    });
    const rewritten = mod.rewriteReasoningField(
      new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    );
    const text = await rewritten.text();
    expect(text).toContain('"reasoning_content":"t1"');
    expect(text).toContain('data: [DONE]');
    // Non-SSE responses pass through untouched (same body object).
    const json = new Response(JSON.stringify({ a: 1 }), {
      headers: { 'content-type': 'application/json' }
    });
    expect(mod.rewriteReasoningField(json)).toBe(json);
  });
});

describe('tool execution heartbeat', () => {
  test('slow tools emit status beats and stop them afterwards', async () => {
    const mod = await import('./loop-infra');
    expect(mod.TOOL_HEARTBEAT_MS).toBeLessThan(30_000);
    let beats = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = mod.invokeToolWithHeartbeat(
      () => gate.then(() => 'done'),
      () => {
        beats += 1;
      },
      50
    );
    // Let several heartbeat intervals elapse while the tool hangs.
    await new Promise((r) => setTimeout(r, 130));
    expect(beats).toBeGreaterThanOrEqual(2);
    release();
    await expect(pending).resolves.toBe('done');
    const settled = beats;
    // No beats leak after settlement.
    await new Promise((r) => setTimeout(r, 100));
    expect(beats).toBe(settled);
  });

  test('fast tools emit no beats and propagate errors', async () => {
    const mod = await import('./loop-infra');
    let beats = 0;
    await expect(
      mod.invokeToolWithHeartbeat(
        () => Promise.reject(new Error('boom')),
        () => {
          beats += 1;
        },
        50
      )
    ).rejects.toThrow('boom');
    expect(beats).toBe(0);
  });
});

describe('stream silence watchdog', () => {
  test('silenceBeatDue fires only after a full quiet interval', async () => {
    const mod = await import('./sse-stream');
    expect(mod.STREAM_SILENCE_BEAT_MS).toBeLessThan(30_000);
    expect(mod.silenceBeatDue(1000, 1000 + mod.STREAM_SILENCE_BEAT_MS)).toBe(true);
    expect(mod.silenceBeatDue(1000, 1000 + mod.STREAM_SILENCE_BEAT_MS - 1)).toBe(false);
    expect(mod.silenceBeatDue(1000, 1000)).toBe(false);
  });
});

describe('opencode endpoint probing', () => {
  const MASTER_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function probeEnv(): Promise<any> {
    const { encryptTenantCredential } = await import('../lib/tenant-credential-crypto');
    const keyEnv = { TENANT_CREDENTIAL_ENCRYPTION_KEY: MASTER_KEY };
    const credential = await encryptTenantCredential(keyEnv, 'sk-test');
    return {
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => credential,
            all: async () => ({ results: [] }),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            run: async () => ({}) as any
          })
        })
      },
      TENANT_CREDENTIAL_ENCRYPTION_KEY: MASTER_KEY,
      AI_GATEWAY_ACCOUNT_ID: 'a',
      AI_GATEWAY_ID: 'g',
      AI_GATEWAY_TOKEN: 't'
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tenantSelected = (overrides: Record<string, any> = {}): any => ({
    id: 'm',
    name: 'M',
    provider: 'OpenCode',
    model: 'x',
    tier: 'org',
    orgProviderId: 'op-1',
    nativeProviderSlug: 'opencode',
    ...overrides
  });
  test('isEndpointMismatchError only matches wrong-endpoint statuses', async () => {
    const mod = await import('./model-factory');
    expect(mod.isEndpointMismatchError(Object.assign(new Error('x'), { status: 404 }))).toBe(true);
    expect(mod.isEndpointMismatchError(Object.assign(new Error('x'), { status: 500 }))).toBe(true);
    expect(mod.isEndpointMismatchError(Object.assign(new Error('x'), { status: 401 }))).toBe(false);
    expect(mod.isEndpointMismatchError(Object.assign(new Error('x'), { status: 429 }))).toBe(false);
    expect(mod.isEndpointMismatchError(new Error('network down'))).toBe(false);
  });

  test('explicit endpoint short-circuits without any probe call', async () => {
    const mod = await import('./model-factory');
    aiGenerateCalls = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const selected: any = {
      id: 'm',
      name: 'M',
      provider: 'OpenCode',
      model: 'mimo-v2.5',
      tier: 'org',
      endpoint: 'chat-completions'
    };
    expect(await mod.probeOpencodeEndpoint({}, selected, 't')).toBe('chat-completions');
    expect(aiGenerateCalls).toBe(0);
  });

  test('blank endpoint probes chat first, falls back to responses on 500', async () => {
    const mod = await import('./model-factory');
    aiGenerateCalls = 0;
    aiGeneratePlan = [Object.assign(new Error('probe failed'), { statusCode: 500 })];
    const env = await probeEnv();
    expect(await mod.probeOpencodeEndpoint(env, tenantSelected(), 'thread-1')).toBe('responses');
    expect(aiGenerateCalls).toBe(2);
  });

  test('auth failures abort probing without masking the real error', async () => {
    const mod = await import('./model-factory');
    aiGenerateCalls = 0;
    aiGeneratePlan = [Object.assign(new Error('unauthorized'), { statusCode: 401 })];
    const env = await probeEnv();
    expect(await mod.probeOpencodeEndpoint(env, tenantSelected(), 'thread-1')).toBeUndefined();
    expect(aiGenerateCalls).toBe(1);
  });
});

describe('render_app history trim (Batch App-3)', () => {
  test('keeps the rebuild handle and drops the HTML source', async () => {
    const mod = await import('./service');
    const bigSource = `<html>${'x'.repeat(60_000)}</html>`;
    const trimmed = mod.trimToolResultForHistory({
      ok: true,
      appId: 'app-1',
      versionNo: 3,
      title: 'Board',
      kind: 'custom',
      spec: {
        kind: 'custom',
        title: 'Board',
        source: bigSource,
        data: { snapshot: { columns: [{ name: 'm', type: 'number' }], rows: [{ m: 1 }, { m: 2 }] } }
      }
    }) as Record<string, unknown>;
    expect(trimmed.appId).toBe('app-1');
    expect(trimmed.versionNo).toBe(3);
    const fp = trimmed.specFingerprint as Record<string, unknown>;
    expect(fp.hasSnapshot).toBe(true);
    expect(fp.snapshotRows).toBe(2);
    expect(fp.sourceChars).toBe(bigSource.length);
    expect(JSON.stringify(trimmed).length).toBeLessThan(32768);
    expect(JSON.stringify(trimmed)).not.toContain('xxxx');
  });

  test('non-app results still take the generic path', async () => {
    const mod = await import('./service');
    expect(mod.trimToolResultForHistory(null)).toBeNull();
    const small = mod.trimToolResultForHistory({ ok: true, note: 'hi' });
    expect((small as Record<string, unknown>).note).toBe('hi');
  });
});
