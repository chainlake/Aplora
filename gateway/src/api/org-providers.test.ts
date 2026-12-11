// Integration tests for Org/Personal AI providers + tenant credential envelope
// encryption. Uses bun:sqlite as a D1 stand-in (same harness as other tests).
//
// Coverage for the acceptance criteria:
//   - Org Admin creates an org provider + model; an org member (non-admin) can
//     see/use it but cannot edit/delete it.
//   - A personal provider is visible only to its owner (not even to Org Admin).
//   - Encryption: the D1 ciphertext is not the plaintext; rotating the
//     credential changes the IV/ciphertext.
//   - No API response carries plaintext or ciphertext credential content.
//   - gatewayAgentModels: personal default beats org default beats platform
//     default.
//   - Deleting a provider cascades its models + credential.

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { handleOrgProviders } from './org-providers';
import { agentStatus } from './agent';
import { gatewayAgentModels } from '../agents/models';
import type { Env, Identity } from '../types';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');
const MASTER_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

function buildD1(sqlite: Database) {
  function prepare(sql: string) {
    function makeBound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...(args as never[]));
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const stmt = sqlite.prepare(sql);
          const rows = stmt.all(...(args as never[]));
          return { results: rows as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const stmt = sqlite.prepare(sql);
          const result = stmt.run(...(args as never[]));
          return { meta: { changes: result.changes } };
        }
      };
    }
    return {
      bind(...args: unknown[]) {
        return makeBound(args);
      },
      first: <T>() => makeBound([]).first<T>(),
      all: <T>() => makeBound([]).all<T>(),
      run: () => makeBound([]).run()
    };
  }
  return {
    async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
      const results: unknown[] = [];
      for (const stmt of statements as Array<{ run: () => Promise<unknown> }>) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare
  } as unknown as D1Database;
}

function applyMigrations(sqlite: Database): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    sqlite.transaction(() => {
      sqlite.exec(sql);
    })();
  }
}

let sqlite: Database;
let env: Env;

beforeEach(() => {
  sqlite = new Database(':memory:');
  applyMigrations(sqlite);
  // D1 enables foreign keys by default; the bun:sqlite stand-in needs this for
  // ON DELETE CASCADE to fire during provider deletion tests.
  sqlite.exec('PRAGMA foreign_keys = ON');
  env = { DB: buildD1(sqlite), TENANT_CREDENTIAL_ENCRYPTION_KEY: MASTER_KEY } as Env;
});

afterEach(() => {
  sqlite.close();
});

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    sub: overrides.sub ?? 'u-admin',
    orgId: overrides.orgId ?? 'org-1',
    organizationId: overrides.organizationId ?? 'org-1',
    organizationRole: overrides.organizationRole ?? 'org:admin',
    platformRole: overrides.platformRole ?? 'user',
    exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 60
  };
}

function makeJsonRequest(body: unknown, method = 'POST'): Request {
  return new Request('https://gateway/api/org-providers', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function orgAdmin(): Identity {
  return makeIdentity({ sub: 'u-admin', organizationRole: 'org:admin' });
}
function orgMember(): Identity {
  return makeIdentity({ sub: 'u-member', organizationRole: 'org:member' });
}
function otherUser(): Identity {
  return makeIdentity({ sub: 'u-other', organizationRole: 'org:member' });
}

describe('org-level provider lifecycle', () => {
  test('Org Admin creates an org provider + model; org member can see but cannot edit', async () => {
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Org LLM',
        providerType: 'openai-compatible',
        baseUrl: 'https://llm.example.com',
        apiKey: 'sk-org-secret'
      }),
      '/api/org-providers'
    );
    expect(create.status).toBe(201);
    const created = ((await create.json()) as { data: { id: string; hasCredential: boolean } })
      .data;
    expect(created.hasCredential).toBe(true);

    const addModel = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'GPT-4o', model: 'gpt-4o', isDefault: true }),
      `/api/org-providers/${created.id}/models`
    );
    expect(addModel.status).toBe(201);

    // Org member can list (scope=org) and sees the provider + model.
    const list = await handleOrgProviders(
      env,
      orgMember(),
      new Request('https://gateway/api/org-providers?scope=org'),
      '/api/org-providers'
    );
    const payload = (await list.json()) as {
      data: Array<{ id: string; name: string; models: unknown[]; hasCredential: boolean }>;
    };
    const found = payload.data.find((item) => item.id === created.id);
    expect(found).toBeTruthy();
    expect(found!.models.length).toBe(1);
    // hasCredential is a boolean, never the secret itself.
    expect(typeof found!.hasCredential).toBe('boolean');

    // Org member cannot edit (403).
    const edit = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({ name: 'Hacked' }, 'PATCH'),
      `/api/org-providers/${created.id}`
    );
    expect(edit.status).toBe(403);

    // Org member cannot delete.
    const del = await handleOrgProviders(
      env,
      orgMember(),
      new Request('https://gateway/api/org-providers', { method: 'DELETE' }),
      `/api/org-providers/${created.id}`
    );
    expect(del.status).toBe(403);

    // Org Admin can delete; models + credential cascade.
    const delAdmin = await handleOrgProviders(
      env,
      orgAdmin(),
      new Request('https://gateway/api/org-providers', { method: 'DELETE' }),
      `/api/org-providers/${created.id}`
    );
    expect(delAdmin.status).toBe(200);
    const cred = await env.DB.prepare(
      'SELECT id FROM tenant_provider_credentials WHERE org_provider_id = ?'
    )
      .bind(created.id)
      .first();
    const models = await env.DB.prepare(
      'SELECT id FROM org_provider_models WHERE org_provider_id = ?'
    )
      .bind(created.id)
      .first();
    expect(cred).toBeNull();
    expect(models).toBeNull();
  });

  test('non-org-admin cannot create an org-level provider (403)', async () => {
    const create = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({
        scope: 'org',
        name: 'X',
        providerType: 'openai-compatible',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    expect(create.status).toBe(403);
  });
});

describe('personal-level provider isolation', () => {
  test('a personal provider is visible only to its owner', async () => {
    const create = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({
        scope: 'personal',
        name: 'My Key',
        providerType: 'openai-compatible',
        baseUrl: 'https://me.example.com',
        apiKey: 'sk-personal-secret',
        ownerUserId: 'u-hacker'
      }),
      '/api/org-providers'
    );
    expect(create.status).toBe(201);
    const created = ((await create.json()) as { data: { id: string } }).data;

    // Even Org Admin cannot see another user's personal provider.
    const adminList = await handleOrgProviders(
      env,
      orgAdmin(),
      new Request('https://gateway/api/org-providers'),
      '/api/org-providers'
    );
    const adminPayload = (await adminList.json()) as { data: Array<{ id: string }> };
    expect(adminPayload.data.map((item) => item.id)).not.toContain(created.id);

    // Owner sees it.
    const ownerList = await handleOrgProviders(
      env,
      orgMember(),
      new Request('https://gateway/api/org-providers?scope=personal'),
      '/api/org-providers'
    );
    const ownerPayload = (await ownerList.json()) as { data: Array<{ id: string }> };
    expect(ownerPayload.data.map((item) => item.id)).toContain(created.id);

    // Another member cannot edit it.
    const edit = await handleOrgProviders(
      env,
      otherUser(),
      makeJsonRequest({ name: 'Hacked' }, 'PATCH'),
      `/api/org-providers/${created.id}`
    );
    expect(edit.status).toBe(403);
  });

  test('a member can create a personal provider without being org admin', async () => {
    const create = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({
        scope: 'personal',
        name: 'My',
        providerType: 'openai-compatible',
        baseUrl: 'https://me.example.com',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    expect(create.status).toBe(201);
  });

  test('native provider creation requires a valid active catalog slug', async () => {
    // Migration 0006 seeds ai_native_provider_catalog (e.g. 'anthropic').

    // Invalid slug is rejected.
    const bad = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({
        scope: 'personal',
        name: 'X',
        providerType: 'native',
        slug: 'not-a-real-provider',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    expect(bad.status).toBe(400);

    // Valid slug succeeds and records nativeProviderSlug.
    const good = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({
        scope: 'personal',
        name: 'Anthropic (mine)',
        providerType: 'native',
        slug: 'anthropic',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    expect(good.status).toBe(201);
    const created = ((await good.json()) as { data: { nativeProviderSlug?: string } }).data;
    expect(created.nativeProviderSlug).toBe('anthropic');
  });
});

describe('credential envelope encryption at rest', () => {
  test('D1 ciphertext is not the plaintext; rotating changes the IV', async () => {
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Enc',
        providerType: 'openai-compatible',
        baseUrl: 'https://x.example.com',
        apiKey: 'sk-plaintext-key-12345'
      }),
      '/api/org-providers'
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const first = await env.DB.prepare(
      'SELECT ciphertext, iv FROM tenant_provider_credentials WHERE org_provider_id = ?'
    )
      .bind(id)
      .first<{ ciphertext: string; iv: string }>();
    expect(first).not.toBeNull();
    expect(first!.ciphertext).not.toContain('sk-plaintext-key-12345');

    // Rotate to a new key.
    const rotate = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ apiKey: 'sk-new-key-67890' }, 'PUT'),
      `/api/org-providers/${id}/credential`
    );
    expect(rotate.status).toBe(200);
    const rotatePayload = (await rotate.json()) as { data: Record<string, unknown> };
    // Response carries only a boolean + timestamp — never ciphertext/plaintext.
    expect(Object.keys(rotatePayload.data).sort()).toEqual(['hasCredential', 'id', 'updatedAt']);
    expect(rotatePayload.data.hasCredential).toBe(true);

    const second = await env.DB.prepare(
      'SELECT ciphertext, iv FROM tenant_provider_credentials WHERE org_provider_id = ?'
    )
      .bind(id)
      .first<{ ciphertext: string; iv: string }>();
    expect(second!.iv).not.toBe(first!.iv);
    expect(second!.ciphertext).not.toBe(first!.ciphertext);
    expect(second!.ciphertext).not.toContain('sk-new-key-67890');
  });

  test('list responses never include ciphertext or plaintext credential content', async () => {
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'S',
        providerType: 'openai-compatible',
        baseUrl: 'https://s.example.com',
        apiKey: 'sk-secret-A'
      }),
      '/api/org-providers'
    );
    const created = ((await create.json()) as { data: { id: string } }).data;

    const list = await handleOrgProviders(
      env,
      orgAdmin(),
      new Request('https://gateway/api/org-providers'),
      '/api/org-providers'
    );
    const raw = await list.text();
    expect(raw).not.toContain('sk-secret-A');
    expect(raw).not.toContain('ciphertext');
  });
});

describe('gatewayAgentModels resolution priority', () => {
  test('personal default wins over org default over platform default', async () => {
    // Platform shared model (default).
    await env.DB.prepare(
      'INSERT INTO ai_shared_models (id, name, provider, provider_model_id, model, enabled, is_default, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)'
    )
      .bind(
        'pm1',
        'Platform Default',
        'deepseek',
        'pm1',
        'deepseek-chat',
        'u-platform',
        new Date().toISOString(),
        new Date().toISOString()
      )
      .run();

    // Org tenant provider + model (org default).
    const orgCreate = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Org LLM',
        providerType: 'openai-compatible',
        baseUrl: 'https://org.example.com',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    const orgId = ((await orgCreate.json()) as { data: { id: string } }).data.id;
    await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'Org Model', model: 'org-model', isDefault: true }),
      `/api/org-providers/${orgId}/models`
    );

    // Personal tenant provider + model (personal default).
    const personalCreate = await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({
        scope: 'personal',
        name: 'My',
        providerType: 'openai-compatible',
        baseUrl: 'https://me.example.com',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    const personalId = ((await personalCreate.json()) as { data: { id: string } }).data.id;
    await handleOrgProviders(
      env,
      orgMember(),
      makeJsonRequest({ name: 'My Model', model: 'my-model', isDefault: true }),
      `/api/org-providers/${personalId}/models`
    );

    const models = await gatewayAgentModels(env, orgMember());
    const defaultModel = models.find((model) => model.isDefault);
    expect(defaultModel).toBeTruthy();
    expect(defaultModel!.tier).toBe('personal');
    expect(defaultModel!.model).toBe('my-model');

    // The org tenant model is present for an org member.
    expect(models.some((m) => m.tier === 'org' && m.model === 'org-model')).toBe(true);
    // The personal model is only visible to its owner.
    const otherModels = await gatewayAgentModels(env, otherUser());
    expect(otherModels.some((m) => m.model === 'my-model')).toBe(false);
  });
});

describe('provider baseUrl endpoint-path guard', () => {
  test('create rejects a baseUrl that already includes the endpoint path', async () => {
    for (const baseUrl of [
      'https://opencode.ai/zen/go/v1/responses',
      'https://opencode.ai/zen/go/v1/responses/',
      'https://llm.example.com/v1/chat/completions'
    ]) {
      const res = await handleOrgProviders(
        env,
        orgAdmin(),
        makeJsonRequest({
          scope: 'org',
          name: 'Bad',
          providerType: 'openai-compatible',
          baseUrl,
          apiKey: 'k'
        }),
        '/api/org-providers'
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string; message?: string };
      expect(JSON.stringify(body)).toContain('API root');
    }
  });

  test('create accepts an API root with or without a path prefix', async () => {
    for (const baseUrl of [
      'https://llm.example.com',
      'https://llm.example.com/v1',
      'https://opencode.ai/zen/go/v1',
      'https://gateway.example.com/custom/openai/'
    ]) {
      const res = await handleOrgProviders(
        env,
        orgAdmin(),
        makeJsonRequest({
          scope: 'org',
          name: 'Good',
          providerType: 'openai-compatible',
          baseUrl,
          apiKey: 'k'
        }),
        '/api/org-providers'
      );
      expect(res.status).toBe(201);
    }
  });

  test('PATCH rejects an endpoint-path baseUrl but accepts correcting it', async () => {
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Fix me',
        providerType: 'openai-compatible',
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const bad = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ baseUrl: 'https://llm.example.com/v1/responses' }, 'PATCH'),
      `/api/org-providers/${id}`
    );
    expect(bad.status).toBe(400);

    // A name-only PATCH does not re-validate the stored URL.
    const nameOnly = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'Renamed' }, 'PATCH'),
      `/api/org-providers/${id}`
    );
    expect(nameOnly.status).toBe(200);

    const fix = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ baseUrl: 'https://opencode.ai/zen/go/v1' }, 'PATCH'),
      `/api/org-providers/${id}`
    );
    expect(fix.status).toBe(200);
  });
});

describe('org provider model endpoint override', () => {
  test('add/patch round-trips endpoint; invalid values are rejected', async () => {
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Ep',
        providerType: 'openai-compatible',
        baseUrl: 'https://ep.example.com',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    const { id } = ((await create.json()) as { data: { id: string } }).data;

    const bad = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'M', model: 'm', endpoint: 'messages' }),
      `/api/org-providers/${id}/models`
    );
    expect(bad.status).toBe(400);

    const add = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'M', model: 'm', endpoint: 'chat-completions' }),
      `/api/org-providers/${id}/models`
    );
    expect(add.status).toBe(201);
    const added = ((await add.json()) as { data: { id: string; endpoint: string } }).data;
    expect(added.endpoint).toBe('chat-completions');

    const patchBad = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ endpoint: 'sse' }, 'PATCH'),
      `/api/org-provider-models/${added.id}`
    );
    expect(patchBad.status).toBe(400);

    const patch = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ endpoint: 'responses' }, 'PATCH'),
      `/api/org-provider-models/${added.id}`
    );
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as { data: { endpoint: string } }).data.endpoint).toBe(
      'responses'
    );
  });
});

describe('learned model endpoint cache', () => {
  test('persistLearnedEndpoint fills blanks only, never overrides explicit choices', async () => {
    const { persistLearnedEndpoint } = await import('../agents/model-factory');
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Learn',
        providerType: 'openai-compatible',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'k'
      }),
      '/api/org-providers'
    );
    const { id: providerId } = ((await create.json()) as { data: { id: string } }).data;
    const add = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'M', model: 'm' }),
      `/api/org-providers/${providerId}/models`
    );
    const { id: modelId } = ((await add.json()) as { data: { id: string } }).data;

    await persistLearnedEndpoint(env, modelId, 'chat-completions');
    const learned = await env.DB.prepare('SELECT endpoint FROM org_provider_models WHERE id = ?')
      .bind(modelId)
      .first<{ endpoint: string | null }>();
    expect(learned?.endpoint).toBe('chat-completions');

    // Explicit user choice wins over a later learned value.
    await persistLearnedEndpoint(env, modelId, 'responses');
    const kept = await env.DB.prepare('SELECT endpoint FROM org_provider_models WHERE id = ?')
      .bind(modelId)
      .first<{ endpoint: string | null }>();
    expect(kept?.endpoint).toBe('chat-completions');
  });
});

describe('POST /api/org-providers/fetch-models', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function member() {
    return makeIdentity({ sub: 'u-member', organizationRole: 'org:member' });
  }

  function mockUpstream(payload: unknown, status = 200) {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' }
      })) as typeof fetch;
  }

  test('lists OpenAI-shape model ids for any signed-in member', async () => {
    mockUpstream({ data: [{ id: 'qwen3:14b' }, { id: 'qwen3:8b' }, { nope: 1 }] });
    const res = await handleOrgProviders(
      env,
      member(),
      makeJsonRequest({ baseUrl: 'https://llm.example.com/v1', apiKey: 'k' }),
      '/api/org-providers/fetch-models'
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { models: string[] } }).data.models).toEqual([
      'qwen3:14b',
      'qwen3:8b'
    ]);
  });

  test('rejects loopback targets', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    for (const baseUrl of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:11434/v1',
      'http://[::1]:11434/v1'
    ]) {
      const res = await handleOrgProviders(
        env,
        member(),
        makeJsonRequest({ baseUrl }),
        '/api/org-providers/fetch-models'
      );
      expect(res.status).toBe(400);
    }
    expect(called).toBe(false);
  });

  test('rejects endpoint-suffixed base URLs and non-array payloads', async () => {
    const bad = await handleOrgProviders(
      env,
      member(),
      makeJsonRequest({ baseUrl: 'https://x.example.com/v1/chat/completions' }),
      '/api/org-providers/fetch-models'
    );
    expect(bad.status).toBe(400);
    mockUpstream({ data: { models: [] } });
    const odd = await handleOrgProviders(
      env,
      member(),
      makeJsonRequest({ baseUrl: 'https://x.example.com/v1' }),
      '/api/org-providers/fetch-models'
    );
    expect(odd.status).toBe(502);
  });

  test('maps upstream failures to 502', async () => {
    mockUpstream({ error: 'down' }, 500);
    const res = await handleOrgProviders(
      env,
      member(),
      makeJsonRequest({ baseUrl: 'https://x.example.com/v1' }),
      '/api/org-providers/fetch-models'
    );
    expect(res.status).toBe(502);
  });
});

describe('agentStatus', () => {
  test('BYOK org models enable chat even without a LiteLLM proxy', async () => {
    const create = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({
        scope: 'org',
        name: 'Local Ollama',
        providerType: 'openai-compatible',
        baseUrl: 'http://ollama.example.test:11434/v1'
      }),
      '/api/org-providers'
    );
    expect(create.status).toBe(201);
    const providerId = ((await create.json()) as { data: { id: string } }).data.id;
    const added = await handleOrgProviders(
      env,
      orgAdmin(),
      makeJsonRequest({ name: 'qwen3:8b', model: 'qwen3:8b', isDefault: true }),
      `/api/org-providers/${providerId}/models`
    );
    expect(added.status).toBe(201);

    const res = await agentStatus(env, orgAdmin());
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { enabled: boolean; provider: string } }).data).toEqual({
      enabled: true,
      provider: 'tenant'
    });
  });
});
