import { requireOrganizationAdmin } from '../auth/organization-admin';

import { failure, json } from '../lib/http';
import { providerBaseUrlError } from '../lib/provider-base-url';
import type { Env, Identity } from '../types';

interface ProviderRow {
  id: string;
  name: string;
  slug: string;
  providerType: 'native' | 'openai-compatible';
  baseUrl: string | null;
  credentialAlias: string | null;
  cloudflareProviderId: string | null;
  isActive: number;
  createdAt: string;
  updatedAt: string;
}
interface ProviderModelRow {
  id: string;
  providerId: string;
  name: string;
  model: string;
  parametersJson: string | null;
  isActive: number;
  createdAt: string;
  updatedAt: string;
  providerName?: string;
  providerSlug?: string;
  providerAlias?: string | null;
}
interface NativeProviderRow {
  id: string;
  name: string;
  slug: string;
  isActive: number;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

function asText(value: unknown, label: string, max = 120, pattern?: RegExp): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim().length > max ||
    (pattern && !pattern.test(value.trim()))
  )
    throw new Error(`${label} is invalid.`);
  return value.trim();
}
function asUrl(value: unknown): string {
  const url = asText(value, 'baseUrl', 512);
  if (!url.startsWith('https://')) throw new Error('baseUrl must use HTTPS.');
  const endpointError = providerBaseUrlError(url);
  if (endpointError) throw new Error(endpointError);
  return url.replace(/\/$/, '');
}
function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}
async function providers(env: Env): Promise<ProviderRow[]> {
  return (
    await env.DB.prepare(
      'SELECT id, name, slug, provider_type AS providerType, base_url AS baseUrl, credential_alias AS credentialAlias, cloudflare_provider_id AS cloudflareProviderId, is_active AS isActive, created_at AS createdAt, updated_at AS updatedAt FROM ai_providers ORDER BY name'
    ).all<ProviderRow>()
  ).results;
}
async function providerModels(env: Env): Promise<ProviderModelRow[]> {
  return (
    await env.DB.prepare(
      'SELECT m.id, m.provider_id AS providerId, m.name, m.model, m.parameters_json AS parametersJson, m.is_active AS isActive, m.created_at AS createdAt, m.updated_at AS updatedAt, p.name AS providerName, p.slug AS providerSlug, p.credential_alias AS providerAlias FROM ai_provider_models m JOIN ai_providers p ON p.id = m.provider_id ORDER BY p.name, m.name'
    ).all<ProviderModelRow>()
  ).results;
}
async function nativeProviders(env: Env): Promise<NativeProviderRow[]> {
  return (
    await env.DB.prepare(
      'SELECT id, name, slug, is_active AS isActive, sort_order AS sortOrder, created_at AS createdAt, updated_at AS updatedAt FROM ai_native_provider_catalog ORDER BY sort_order, name'
    ).all<NativeProviderRow>()
  ).results;
}

async function handleProviders(env: Env, request: Request, id?: string): Promise<Response> {
  if (!id && request.method === 'GET') return json({ success: true, data: await providers(env) });
  if (!id && request.method === 'POST') {
    const body = (await request.json()) as Record<string, unknown>;
    let name = asText(body.name, 'name');
    const providerType = body.providerType === 'openai-compatible' ? 'openai-compatible' : 'native';
    let rawSlug = asText(body.slug, 'slug', 64, /^[a-z0-9][a-z0-9-]*$/);
    const alias =
      body.credentialAlias === undefined || body.credentialAlias === ''
        ? null
        : asText(body.credentialAlias, 'credentialAlias', 64, /^[a-z0-9][a-z0-9-]*$/);
    const active = bool(body.isActive, true);
    const now = new Date().toISOString();
    const providerId = crypto.randomUUID();
    if (providerType === 'native') {
      const native = (await nativeProviders(env)).find(
        (item) => item.slug === rawSlug && item.isActive
      );
      if (!native)
        return failure('Select an enabled native provider from the platform catalog.', 400);
      name = native.name;
      rawSlug = native.slug;
    }
    let slug = rawSlug;
    let baseUrl: string | null = null;
    if (providerType === 'openai-compatible') {
      baseUrl = asUrl(body.baseUrl);
      slug = `custom-${rawSlug}`;
    }
    // Platform-tier models are routed through the gateway proxy
    // (agentgateway, formerly LiteLLM). Their upstream credentials live in
    // that proxy's config, not in the app database. The connect form still
    // accepts an apiKey for backwards compatibility with older Console
    // bundles, so validate it but deliberately do not persist it.
    if (body.apiKey !== undefined && body.apiKey !== '') asText(body.apiKey, 'apiKey', 1024);
    // Cloudflare Secrets Store syncing is retired; there is nothing to sync.
    if (body.syncCredential === true)
      return failure(
        'Credential syncing is no longer supported. Platform provider keys are configured in the agentgateway config.',
        400
      );
    await env.DB.prepare(
      'INSERT INTO ai_providers (id, name, slug, provider_type, base_url, credential_alias, cloudflare_provider_id, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(providerId, name, slug, providerType, baseUrl, alias, null, Number(active), now, now)
      .run();
    return json(
      { success: true, data: (await providers(env)).find((item) => item.id === providerId) },
      201
    );
  }
  const current = (await providers(env)).find((item) => item.id === id);
  if (!current) return failure('Provider not found.', 404);
  if (request.method === 'DELETE') {
    const linkedIds = (
      (
        await env.DB.prepare('SELECT id FROM ai_provider_models WHERE provider_id = ?')
          .bind(id)
          .all<{ id: string }>()
      ).results ?? []
    ).map((row) => row.id);
    const cascade = new URL(request.url).searchParams.get('cascade') === 'true';
    if (linkedIds.length > 0 && !cascade)
      return failure('Delete provider models before deleting this provider.', 409);
    if (cascade && linkedIds.length > 0) {
      const placeholders = linkedIds.map(() => '?').join(',');
      await env.DB.prepare(
        `DELETE FROM ai_shared_models WHERE provider_model_id IN (${placeholders})`
      )
        .bind(...linkedIds)
        .run();
      await env.DB.prepare('DELETE FROM ai_provider_models WHERE provider_id = ?').bind(id).run();
    }
    await env.DB.prepare('DELETE FROM ai_providers WHERE id = ?').bind(id).run();
    return json({ success: true });
  }
  if (request.method === 'PATCH') {
    const body = (await request.json()) as Record<string, unknown>;
    const name = body.name === undefined ? current.name : asText(body.name, 'name');
    const active = bool(body.isActive, Boolean(current.isActive));
    const alias =
      body.credentialAlias === undefined
        ? current.credentialAlias
        : body.credentialAlias
          ? asText(body.credentialAlias, 'credentialAlias', 64, /^[a-z0-9][a-z0-9-]*$/)
          : null;
    const baseUrl = body.baseUrl === undefined ? current.baseUrl : asUrl(body.baseUrl);
    if (body.apiKey !== undefined && body.apiKey !== '') asText(body.apiKey, 'apiKey', 1024);
    if (body.syncCredential === true)
      return failure(
        'Credential syncing is no longer supported. Platform provider keys are configured in the agentgateway config.',
        400
      );
    const now = new Date().toISOString();
    await env.DB.prepare(
      'UPDATE ai_providers SET name = ?, base_url = ?, credential_alias = ?, is_active = ?, updated_at = ? WHERE id = ?'
    )
      .bind(name, baseUrl, alias, Number(active), now, id)
      .run();
    return json({ success: true, data: (await providers(env)).find((item) => item.id === id) });
  }
  return failure('Unsupported provider operation.', 405);
}

/**
 * Native provider catalog is read-only reference data seeded by migration
 * (0006_ai_native_provider_catalog.sql). Adding a native provider type is a
 * migration change, not a UI action — so only GET is supported here. It is
 * served to every role (the catalog picker is shown to Platform Admin, Org
 * Admin, and Org Member alike).
 */
async function handleNativeProviders(env: Env): Promise<Response> {
  return json({ success: true, data: await nativeProviders(env) });
}

async function handleProviderModels(env: Env, request: Request, id?: string): Promise<Response> {
  if (!id && request.method === 'GET')
    return json({ success: true, data: await providerModels(env) });
  if (!id && request.method === 'POST') {
    const body = (await request.json()) as Record<string, unknown>;
    const providerId = asText(body.providerId, 'providerId', 100);
    const provider = (await providers(env)).find((item) => item.id === providerId);
    if (!provider) return failure('Provider not found.', 404);
    const now = new Date().toISOString();
    const modelId = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO ai_provider_models (id, provider_id, name, model, parameters_json, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        modelId,
        providerId,
        asText(body.name, 'name'),
        asText(body.model, 'model', 160),
        body.parameters ? JSON.stringify(body.parameters) : null,
        Number(bool(body.isActive, true)),
        now,
        now
      )
      .run();
    return json(
      { success: true, data: (await providerModels(env)).find((item) => item.id === modelId) },
      201
    );
  }
  const current = (await providerModels(env)).find((item) => item.id === id);
  if (!current) return failure('Provider model not found.', 404);
  if (request.method === 'DELETE') {
    const linked = await env.DB.prepare(
      'SELECT id FROM ai_shared_models WHERE provider_model_id = ? LIMIT 1'
    )
      .bind(id)
      .first();
    if (linked) return failure('Remove models using this Provider model first.', 409);
    await env.DB.prepare('DELETE FROM ai_provider_models WHERE id = ?').bind(id).run();
    return json({ success: true });
  }
  if (request.method === 'PATCH') {
    const body = (await request.json()) as Record<string, unknown>;
    const now = new Date().toISOString();
    const name = body.name === undefined ? current.name : asText(body.name, 'name');
    const model = body.model === undefined ? current.model : asText(body.model, 'model', 160);
    const active = bool(body.isActive, Boolean(current.isActive));
    await env.DB.prepare(
      'UPDATE ai_provider_models SET name = ?, model = ?, is_active = ?, updated_at = ? WHERE id = ?'
    )
      .bind(name, model, Number(active), now, id)
      .run();
    return json({
      success: true,
      data: (await providerModels(env)).find((item) => item.id === id)
    });
  }
  return failure('Unsupported provider model operation.', 405);
}

export async function handleAiCatalog(
  env: Env,
  ctx: Identity,
  request: Request,
  path: string
): Promise<Response> {
  // The native provider catalog is read-only reference data readable by every
  // role (the Providers connect flow shows it to Platform/Org Admin/Member).
  const native = path.match(/^\/api\/ai-catalog\/native-providers(?:\/([^/]+))?$/);
  if (native) {
    if (request.method !== 'GET') return failure('Unsupported catalog operation.', 405);
    return handleNativeProviders(env);
  }
  // Provider / provider-model management stays gated to org admins
  // (docs §3.3), same as ai-settings.ts. There is no platform tier anymore:
  // org admins are the top of the hierarchy.
  requireOrganizationAdmin(ctx);
  const provider = path.match(/^\/api\/ai-catalog\/providers(?:\/([^/]+))?$/);
  if (provider)
    return handleProviders(env, request, provider[1] && decodeURIComponent(provider[1]));
  const model = path.match(/^\/api\/ai-catalog\/provider-models(?:\/([^/]+))?$/);
  if (model) return handleProviderModels(env, request, model[1] && decodeURIComponent(model[1]));
  return failure('AI catalog endpoint not found.', 404);
}
