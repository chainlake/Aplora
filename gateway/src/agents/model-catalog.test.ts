// P0 model-picker metadata (opencode parity): catalog matching,
// extraction, cache behavior, and end-to-end enrichment in
// gatewayAgentModels.

import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';

import {
  MODELS_DEV_CACHE_TTL_MS,
  extractMetadata,
  getModelsDevCatalog,
  lookupMetadata,
  matchCatalogModel,
  resolveCatalogProviderId,
  type SlimCatalog
} from './model-catalog';
import { gatewayAgentModels } from './models';
import type { Env, Identity } from '../types';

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
  return { prepare } as unknown as Env['DB'];
}

const CATALOG: SlimCatalog = {
  deepseek: {
    'deepseek-chat': {
      name: 'DeepSeek Chat',
      family: 'deepseek',
      release_date: '2024-12-01',
      reasoning: false,
      cost: { input: 0.27, output: 1.1 },
      limit: { context: 128000 },
      modalities: { input: ['text'], output: ['text'] }
    },
    'deepseek-reasoner': {
      name: 'DeepSeek Reasoner',
      reasoning: true,
      reasoning_options: [
        { type: 'effort', values: ['low', 'medium', 'high', null] },
        { type: 'budget_tokens', min: 1024 } as unknown as { type: string; values: Array<string | null> }
      ],
      cost: { input: 0.55, output: 2.19 },
      limit: { context: 128000 }
    }
  },
  anthropic: {
    'claude-opus-4-5': {
      canonical_model_id: 'anthropic/claude-opus-4-5',
      reasoning: true,
      cost: { input: 5, output: 25 },
      limit: { context: 200000 },
      modalities: { input: ['text', 'image', 'pdf'], output: ['text'] }
    }
  }
};

describe('resolveCatalogProviderId', () => {
  test('maps console native slugs to models.dev provider ids', () => {
    expect(resolveCatalogProviderId('google-ai-studio')).toBe('google');
    expect(resolveCatalogProviderId('google-vertex-ai')).toBe('google-vertex');
    expect(resolveCatalogProviderId('azure-openai')).toBe('azure');
  });

  test('passes through matching slugs case-insensitively', () => {
    expect(resolveCatalogProviderId('DeepSeek')).toBe('deepseek');
    expect(resolveCatalogProviderId('openai')).toBe('openai');
  });

  test('returns undefined for blank input', () => {
    expect(resolveCatalogProviderId(null)).toBeUndefined();
    expect(resolveCatalogProviderId(undefined)).toBeUndefined();
    expect(resolveCatalogProviderId('  ')).toBeUndefined();
  });
});

describe('matchCatalogModel', () => {
  test('matches exact ids case-insensitively', () => {
    expect(matchCatalogModel(CATALOG, 'deepseek', 'deepseek-chat')?.name).toBe('DeepSeek Chat');
    expect(matchCatalogModel(CATALOG, 'DeepSeek', 'DeepSeek-Chat')?.name).toBe('DeepSeek Chat');
  });

  test('matches canonical_model_id suffixes (bare tenant model strings)', () => {
    expect(matchCatalogModel(CATALOG, 'anthropic', 'claude-opus-4-5')?.reasoning).toBe(true);
  });

  test('returns undefined on misses and null guards', () => {
    expect(matchCatalogModel(CATALOG, 'nope', 'deepseek-chat')).toBeUndefined();
    expect(matchCatalogModel(CATALOG, 'deepseek', 'nope')).toBeUndefined();
    expect(matchCatalogModel(null, 'deepseek', 'deepseek-chat')).toBeUndefined();
    expect(matchCatalogModel(CATALOG, null, 'deepseek-chat')).toBeUndefined();
  });
});

describe('extractMetadata', () => {
  test('projects the served shape and filters null effort values', () => {
    const metadata = extractMetadata(CATALOG.deepseek['deepseek-reasoner']);
    expect(metadata).toEqual({
      cost: { input: 0.55, output: 2.19 },
      reasoning: true,
      reasoningEffortOptions: ['low', 'medium', 'high'],
      contextLimit: 128000
    });
  });

  test('projects release and update dates', () => {
    const metadata = extractMetadata({ release_date: '2024-12-01', last_updated: '2026-09-10' });
    expect(metadata.releaseDate).toBe('2024-12-01');
    expect(metadata.lastUpdated).toBe('2026-09-10');
  });

  test('omits effort options without an effort block and empty input', () => {
    expect(extractMetadata(CATALOG.deepseek['deepseek-chat']).reasoningEffortOptions).toBeUndefined();
    expect(extractMetadata(null)).toEqual({});
    expect(extractMetadata({})).toEqual({});
  });
});

describe('lookupMetadata', () => {
  test('resolves through the provider alias map', () => {
    expect(lookupMetadata(CATALOG, 'deepseek', 'deepseek-chat')?.contextLimit).toBe(128000);
    expect(lookupMetadata(CATALOG, 'custom-thing', 'deepseek-chat')).toBeUndefined();
  });
});

describe('getModelsDevCatalog', () => {
  let sqlite: Database;
  let env: Env;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(
      'CREATE TABLE ai_models_dev_cache (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, fetched_at TEXT NOT NULL)'
    );
    env = { DB: buildD1(sqlite) } as unknown as Env;
  });

  const seedCache = (payload: unknown, fetchedAt: string) => {
    sqlite
      .prepare('INSERT INTO ai_models_dev_cache (id, payload_json, fetched_at) VALUES (?, ?, ?)')
      .run('catalog-v3', JSON.stringify(payload), fetchedAt);
  };

  test('serves a fresh cache row without fetching', async () => {
    seedCache(CATALOG, new Date().toISOString());
    let fetched = false;
    const catalog = await getModelsDevCatalog(env, (async () => {
      fetched = true;
      throw new Error('must not fetch');
    }) as typeof fetch);
    expect(fetched).toBe(false);
    expect(catalog?.deepseek?.['deepseek-chat']?.name).toBe('DeepSeek Chat');
  });

  test('refreshes a stale row and upserts the cache', async () => {
    seedCache({ anthropic: {} }, new Date(Date.now() - MODELS_DEV_CACHE_TTL_MS - 1000).toISOString());
    const catalog = await getModelsDevCatalog(
      env,
      (async () =>
        new Response(
          JSON.stringify({ deepseek: { models: { 'deepseek-chat': { cost: { input: 1, output: 2 } } } } }),
          { status: 200 }
        )) as typeof fetch
    );
    expect(catalog?.deepseek?.['deepseek-chat']?.cost).toEqual({ input: 1, output: 2 });
    const row = sqlite
      .prepare('SELECT payload_json AS payloadJson FROM ai_models_dev_cache WHERE id = ?')
      .get('catalog-v3') as { payloadJson: string };
    expect(JSON.parse(row.payloadJson).deepseek['deepseek-chat'].cost).toEqual({ input: 1, output: 2 });
  });

  test('falls back to the stale row when the refresh fails', async () => {
    seedCache(CATALOG, new Date(Date.now() - MODELS_DEV_CACHE_TTL_MS - 1000).toISOString());
    const catalog = await getModelsDevCatalog(
      env,
      (async () => {
        throw new Error('offline');
      }) as typeof fetch
    );
    expect(catalog?.deepseek?.['deepseek-chat']?.name).toBe('DeepSeek Chat');
  });

  test('returns null with no cache and a failed refresh', async () => {
    const catalog = await getModelsDevCatalog(
      env,
      (async () => new Response('nope', { status: 500 })) as typeof fetch
    );
    expect(catalog).toBeNull();
  });
});

describe('gatewayAgentModels enrichment', () => {
  let sqlite: Database;
  let env: Env;
  const ctx = { organizationId: 'org-1', sub: 'user-1' } as unknown as Identity;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(
      'CREATE TABLE ai_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, provider_type TEXT NOT NULL, base_url TEXT, credential_alias TEXT, cloudflare_provider_id TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
    );
    sqlite.exec(
      'CREATE TABLE ai_provider_models (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL, parameters_json TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(provider_id, model))'
    );
    sqlite.exec(
      'CREATE TABLE ai_shared_models (id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, provider_alias TEXT, provider_model_id TEXT, UNIQUE(provider, model))'
    );
    sqlite.exec(
      'CREATE TABLE ai_organization_model_settings (organization_id TEXT NOT NULL, model_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (organization_id, model_id))'
    );
    sqlite.exec(
      "CREATE TABLE org_providers (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, scope TEXT NOT NULL, owner_user_id TEXT, name TEXT NOT NULL, provider_type TEXT NOT NULL DEFAULT 'openai-compatible', base_url TEXT, native_provider_slug TEXT, is_active INTEGER NOT NULL DEFAULT 1)"
    );
    sqlite.exec(
      'CREATE TABLE org_provider_models (id TEXT PRIMARY KEY, org_provider_id TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT, is_active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0)'
    );
    sqlite.exec(
      'CREATE TABLE ai_models_dev_cache (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, fetched_at TEXT NOT NULL)'
    );
    env = { DB: buildD1(sqlite) } as unknown as Env;

    sqlite
      .prepare("INSERT INTO ai_providers (id, name, slug, provider_type, created_at, updated_at) VALUES ('prov-ds', 'DeepSeek', 'deepseek', 'native', '2026-01-01', '2026-01-01')")
      .run();
    sqlite
      .prepare("INSERT INTO ai_provider_models (id, provider_id, name, model, created_at, updated_at) VALUES ('pm-1', 'prov-ds', 'DeepSeek Chat', 'deepseek-chat', '2026-01-01', '2026-01-01')")
      .run();
    sqlite
      .prepare("INSERT INTO ai_shared_models (id, name, provider, model, enabled, is_default, created_by, created_at, updated_at, provider_model_id) VALUES ('sm-1', 'DeepSeek Chat', 'deepseek', 'deepseek-chat', 1, 1, 'u', '2026-01-01', '2026-01-01', 'pm-1')")
      .run();
    // Tenant native row (OpenAI) + an unmatchable custom row.
    sqlite
      .prepare("INSERT INTO org_providers (id, org_id, scope, owner_user_id, name, native_provider_slug, is_active) VALUES ('op-1', 'org-1', 'org', NULL, 'OpenAI Org', 'openai', 1)")
      .run();
    sqlite
      .prepare("INSERT INTO org_provider_models (id, org_provider_id, name, model, is_active, is_default) VALUES ('om-1', 'op-1', 'GPT', 'gpt-4o', 1, 0)")
      .run();
    sqlite
      .prepare("INSERT INTO org_providers (id, org_id, scope, owner_user_id, name, base_url, is_active) VALUES ('op-2', 'org-1', 'personal', 'user-1', 'Custom', 'https://example.com', 1)")
      .run();
    sqlite
      .prepare("INSERT INTO org_provider_models (id, org_provider_id, name, model, is_active, is_default) VALUES ('om-2', 'op-2', 'Whatever', 'mystery-1', 1, 0)")
      .run();
    sqlite
      .prepare('INSERT INTO ai_models_dev_cache (id, payload_json, fetched_at) VALUES (?, ?, ?)')
      .run(
        'catalog-v3',
        JSON.stringify({
          ...CATALOG,
          openai: {
            'gpt-4o': {
              cost: { input: 2.5, output: 10 },
              limit: { context: 128000 },
              modalities: { input: ['text', 'image'], output: ['text'] },
              reasoning: false,
              family: 'gpt',
              release_date: '2024-05-13'
            }
          }
        }),
        new Date().toISOString()
      );
  });

  test('attaches metadata + free per tier and strips join fields', async () => {
    const models = await gatewayAgentModels(env, ctx);
    const platform = models.find((m) => m.id === 'sm-1')!;
    expect(platform.free).toBe(true);
    expect(platform.cost).toEqual({ input: 0.27, output: 1.1 });
    expect(platform.contextLimit).toBe(128000);
    expect(platform.reasoning).toBe(false);
    expect(platform.family).toBe('deepseek');
    expect(platform.releaseDate).toBe('2024-12-01');
    expect(platform).not.toHaveProperty('providerSlug');
    expect(platform).not.toHaveProperty('providerModelId');

    const tenant = models.find((m) => m.id === 'om-1')!;
    expect(tenant.free).toBe(false);
    expect(tenant.cost).toEqual({ input: 2.5, output: 10 });
    expect(tenant.modalities).toEqual({ input: ['text', 'image'], output: ['text'] });

    const custom = models.find((m) => m.id === 'om-2')!;
    expect(custom.free).toBe(false);
    expect(custom.cost).toBeUndefined();
    expect(custom.contextLimit).toBeUndefined();
  });

  test('vision prefers catalog modalities over the name pattern', async () => {
    // Regression: deepseek-v4.1-flash is image-capable per the catalog but
    // matches no VISION_MODEL_PATTERN family — its pictures must be inlined,
    // not skipped as "needs a vision-capable model".
    sqlite
      .prepare(
        "INSERT INTO ai_shared_models (id, name, provider, model, enabled, is_default, created_by, created_at, updated_at) VALUES ('sm-v', 'DeepSeek V4.1 Flash', 'opencode', 'deepseek-v4.1-flash', 1, 0, 'u', '2026-01-01', '2026-01-01')"
      )
      .run();
    // A regex-matching name the catalog marks text-only: catalog wins,
    // image parts must never be sent to it.
    sqlite
      .prepare(
        "INSERT INTO org_providers (id, org_id, scope, owner_user_id, name, native_provider_slug, is_active) VALUES ('op-3', 'org-1', 'org', NULL, 'Anthropic Org', 'anthropic', 1)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO org_provider_models (id, org_provider_id, name, model, is_active, is_default) VALUES ('om-3', 'op-3', 'Claude Text', 'claude-text-only', 1, 0)"
      )
      .run();
    // A custom row the catalog cannot see keeps the regex fallback.
    sqlite
      .prepare(
        "INSERT INTO org_provider_models (id, org_provider_id, name, model, is_active, is_default) VALUES ('om-4', 'op-2', 'Gemini Custom', 'gemini-99-custom', 1, 0)"
      )
      .run();
    const cached = JSON.parse(
      (sqlite.prepare('SELECT payload_json AS json FROM ai_models_dev_cache WHERE id = ?').get('catalog-v3') as { json: string }).json
    );
    cached.opencode = {
      'deepseek-v4.1-flash': {
        name: 'DeepSeek V4.1 Flash',
        modalities: { input: ['text', 'image'], output: ['text'] }
      }
    };
    cached.anthropic['claude-text-only'] = {
      name: 'Claude Text',
      modalities: { input: ['text'], output: ['text'] }
    };
    sqlite
      .prepare('UPDATE ai_models_dev_cache SET payload_json = ? WHERE id = ?')
      .run(JSON.stringify(cached), 'catalog-v3');

    const models = await gatewayAgentModels(env, ctx);
    // Catalog image-capable, name matches no pattern family.
    expect(models.find((m) => m.id === 'sm-v')!.vision).toBe(true);
    // Catalog text-only overrules a regex-matching name.
    expect(models.find((m) => m.id === 'om-3')!.vision).toBe(false);
    // No catalog entry: regex fallback decides (mystery = false, gemini = true).
    expect(models.find((m) => m.id === 'om-2')!.vision).toBe(false);
    expect(models.find((m) => m.id === 'om-4')!.vision).toBe(true);
  });
});
