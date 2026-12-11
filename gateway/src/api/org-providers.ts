// Org/Personal AI Provider API (tenant providers).
//
// Independent of the resource_permissions scope model: this layer only has
// personal/org scope (no project, no promotion flow). Org is "default visible,
// can be turned off" rather than "default private, requires promotion".
//
// Security boundaries (task §2.3):
//   - Credentials are accepted as plaintext ONLY on create/rotate, then
//     envelope-encrypted (tenant-credential-crypto.ts) and stored in D1.
//   - No API ever returns plaintext or ciphertext — list/detail responses carry
//     at most a `hasCredential` boolean + updatedAt.
//   - No "view credential" endpoint exists (rotate-only), for any role.
//   - All writes verify org_providers.org_id === ctx.orgId; personal additionally
//     requires owner_user_id === ctx.sub.

import { failure, json } from '../lib/http';
import { providerBaseUrlError } from '../lib/provider-base-url';
import { decryptTenantCredential, encryptTenantCredential } from '../lib/tenant-credential-crypto';
import type { Env, Identity } from '../types';

type ProviderScope = 'org' | 'personal';

interface OrgProviderRow {
  id: string;
  orgId: string;
  scope: ProviderScope;
  ownerUserId: string | null;
  name: string;
  providerType: string;
  baseUrl: string | null;
  nativeProviderSlug: string | null;
  isActive: number;
  createdAt: string;
  updatedAt: string;
}

interface OrgProviderModelRow {
  id: string;
  orgProviderId: string;
  name: string;
  model: string;
  isActive: number;
  isDefault: number;
  /** 'responses' | 'chat-completions' | null (null = chat-completions default). */
  endpoint: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Validated model endpoint override shared by add/patch. Returns undefined
 * when absent; the caller 400s on any other invalid value. */
function asEndpoint(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'responses' || value === 'chat-completions') return value;
  return null;
}

function asText(value: unknown, label: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${label} is required.`);
    return undefined;
  }
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new Error(`${label} is invalid (max ${max} characters).`);
  }
  return value.trim();
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function orgIdOf(ctx: Identity): string {
  return ctx.organizationId ?? ctx.orgId;
}

/**
 * Whether `ctx` can manage (edit/delete/rotate/add-model) an org_provider.
 *   - org scope: only Org Admin of the same org.
 *   - personal scope: only the owner user (same org).
 */
async function canManageProvider(
  env: Env,
  ctx: Identity,
  provider: OrgProviderRow
): Promise<boolean> {
  const orgId = orgIdOf(ctx);
  if (provider.orgId !== orgId) return false;
  if (provider.scope === 'personal') return provider.ownerUserId === ctx.sub;
  // org scope
  if (ctx.organizationRole === 'org:admin') return true;
  return false;
}

/**
 * Returns the provider row + 404 Response, or a canManage failure (403) when
 * the actor is not allowed to manage it.
 */
async function loadProviderForWrite(
  env: Env,
  ctx: Identity,
  id: string
): Promise<{ provider: OrgProviderRow } | Response> {
  const orgId = orgIdOf(ctx);
  const provider = await env.DB.prepare(
    `SELECT id, org_id AS orgId, scope, owner_user_id AS ownerUserId, name,
            provider_type AS providerType, base_url AS baseUrl,
            native_provider_slug AS nativeProviderSlug, is_active AS isActive,
            created_at AS createdAt, updated_at AS updatedAt
       FROM org_providers WHERE id = ? AND org_id = ? LIMIT 1`
  )
    .bind(id, orgId)
    .first<OrgProviderRow>();
  if (!provider) return failure('Provider not found.', 404);
  if (!(await canManageProvider(env, ctx, provider))) {
    return failure('You are not allowed to manage this provider.', 403);
  }
  return { provider };
}

async function loadModels(env: Env, providerId: string): Promise<OrgProviderModelRow[]> {
  const rows = await env.DB.prepare(
    `SELECT id, org_provider_id AS orgProviderId, name, model, endpoint, is_active AS isActive,
            is_default AS isDefault, created_at AS createdAt, updated_at AS updatedAt
       FROM org_provider_models WHERE org_provider_id = ? ORDER BY is_default DESC, name`
  )
    .bind(providerId)
    .all<OrgProviderModelRow>();
  return rows.results;
}

async function hasCredential(env: Env, providerId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT id FROM tenant_provider_credentials WHERE org_provider_id = ? LIMIT 1'
  )
    .bind(providerId)
    .first<{ id: string }>();
  return Boolean(row);
}

function toClient(
  provider: OrgProviderRow,
  models: OrgProviderModelRow[],
  configured: boolean
): Record<string, unknown> {
  return {
    id: provider.id,
    scope: provider.scope,
    name: provider.name,
    providerType: provider.providerType,
    nativeProviderSlug: provider.nativeProviderSlug || undefined,
    baseUrl: provider.baseUrl || undefined,
    isActive: Boolean(provider.isActive),
    hasCredential: configured,
    models,
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt
  };
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

async function listOrgProviders(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const orgId = orgIdOf(ctx);
  const scopeParam = url.searchParams.get('scope');
  const scopes: ProviderScope[] =
    scopeParam === 'org' || scopeParam === 'personal' ? [scopeParam] : ['org', 'personal'];

  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (scopes.includes('org')) {
    conditions.push("(scope = 'org' AND org_id = ?)");
    params.push(orgId);
  }
  if (scopes.includes('personal')) {
    conditions.push("(scope = 'personal' AND org_id = ? AND owner_user_id = ?)");
    params.push(orgId, ctx.sub);
  }
  if (!conditions.length) return json({ success: true, data: [] });
  const where = `WHERE (${conditions.join(' OR ')})`;

  const rows = await env.DB.prepare(
    `SELECT id, org_id AS orgId, scope, owner_user_id AS ownerUserId, name,
            provider_type AS providerType, base_url AS baseUrl,
            native_provider_slug AS nativeProviderSlug, is_active AS isActive,
            created_at AS createdAt, updated_at AS updatedAt
       FROM org_providers ${where}
      ORDER BY scope, updated_at DESC`
  )
    .bind(...params)
    .all<OrgProviderRow>();

  const result = [];
  for (const provider of rows.results) {
    result.push(
      toClient(provider, await loadModels(env, provider.id), await hasCredential(env, provider.id))
    );
  }
  return json({ success: true, data: result });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

async function createOrgProvider(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const orgId = orgIdOf(ctx);
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const scope = body.scope === 'org' ? 'org' : body.scope === 'personal' ? 'personal' : undefined;
  if (!scope) return failure('scope must be one of "org" or "personal".', 400);

  // org scope requires Org Admin; personal is any signed-in member.
  if (scope === 'org' && ctx.organizationRole !== 'org:admin') {
    return failure('Organization administrator access required.', 403);
  }

  const name = asText(body.name, 'name', 80);
  const providerType =
    body.providerType === 'native' || body.providerType === 'openai-compatible'
      ? body.providerType
      : undefined;
  if (!providerType)
    return failure('providerType must be one of "native" or "openai-compatible".', 400);
  const baseUrl = asText(body.baseUrl, 'baseUrl', 500, false);
  const apiKey =
    typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
  if (apiKey && apiKey.length > 1024) return failure('apiKey is too long.', 400);

  // For native providers the frontend sends a catalog `slug`; verify it exists
  // and is active so we never mint a record from a decommissioned catalog row.
  let nativeProviderSlug: string | null = null;
  if (providerType === 'native') {
    const slug = typeof body.slug === 'string' && body.slug.trim() ? body.slug.trim() : undefined;
    if (!slug) return failure('slug is required for native providers.', 400);
    const native = await env.DB.prepare(
      'SELECT slug FROM ai_native_provider_catalog WHERE slug = ? AND is_active = 1 LIMIT 1'
    )
      .bind(slug)
      .first<{ slug: string }>();
    if (!native) return failure('Select an enabled native provider from the catalog.', 400);
    nativeProviderSlug = native.slug;
  } else if (baseUrl === undefined) {
    return failure('baseUrl is required for custom providers.', 400);
  }
  if (baseUrl !== undefined) {
    const baseUrlError = providerBaseUrlError(baseUrl);
    if (baseUrlError) return failure(baseUrlError, 400);
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  // Encrypt BEFORE inserting the provider row. The previous order left an
  // orphan provider (visible in AI Settings) when encryption failed, e.g. an
  // invalid TENANT_CREDENTIAL_ENCRYPTION_KEY.
  const encryptedKey = apiKey ? await encryptTenantCredential(env, apiKey) : null;
  await env.DB.prepare(
    'INSERT INTO org_providers (id, org_id, scope, owner_user_id, name, provider_type, base_url, native_provider_slug, is_active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)'
  )
    .bind(
      id,
      orgId,
      scope,
      ctx.sub,
      name,
      providerType,
      baseUrl ?? null,
      nativeProviderSlug,
      ctx.sub,
      now,
      now
    )
    .run();

  if (encryptedKey) {
    await env.DB.prepare(
      'INSERT INTO tenant_provider_credentials (id, org_provider_id, ciphertext, iv, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(crypto.randomUUID(), id, encryptedKey.ciphertext, encryptedKey.iv, now, now)
      .run();
  }

  const provider = await env.DB.prepare(
    `SELECT id, org_id AS orgId, scope, owner_user_id AS ownerUserId, name,
            provider_type AS providerType, base_url AS baseUrl,
            native_provider_slug AS nativeProviderSlug, is_active AS isActive,
            created_at AS createdAt, updated_at AS updatedAt FROM org_providers WHERE id = ?`
  )
    .bind(id)
    .first<OrgProviderRow>();
  return json(
    {
      success: true,
      data: toClient(provider!, [], Boolean(apiKey))
    },
    201
  );
}

// ---------------------------------------------------------------------------
// Patch (name / baseUrl / is_active)
// ---------------------------------------------------------------------------

async function patchOrgProvider(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const loaded = await loadProviderForWrite(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  const { provider } = loaded;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const name = asText(body.name, 'name', 80, false) ?? provider.name;
  const isActive = asBool(body.isActive) ?? Boolean(provider.isActive);
  const baseUrl =
    body.baseUrl === null || body.baseUrl === undefined
      ? provider.baseUrl
      : asText(body.baseUrl, 'baseUrl', 500);
  // Only validate an explicitly-provided URL — a name-only PATCH must not
  // start failing because of a legacy stored value.
  if (typeof body.baseUrl === 'string') {
    const baseUrlError = providerBaseUrlError(body.baseUrl);
    if (baseUrlError) return failure(baseUrlError, 400);
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    'UPDATE org_providers SET name = ?, base_url = ?, is_active = ?, updated_at = ? WHERE id = ?'
  )
    .bind(name, baseUrl ?? null, Number(isActive), now, id)
    .run();
  return json({
    success: true,
    data: toClient(
      { ...provider, name, baseUrl: baseUrl ?? null, isActive: Number(isActive), updatedAt: now },
      await loadModels(env, id),
      await hasCredential(env, id)
    )
  });
}

// ---------------------------------------------------------------------------
// Rotate credential
// ---------------------------------------------------------------------------

async function rotateOrgProviderCredential(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const loaded = await loadProviderForWrite(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  const { provider } = loaded;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const apiKey =
    typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
  if (!apiKey) return failure('apiKey is required to rotate the credential.', 400);
  if (apiKey.length > 1024) return failure('apiKey is too long.', 400);

  const now = new Date().toISOString();
  const { ciphertext, iv } = await encryptTenantCredential(env, apiKey);
  await env.DB.prepare(
    `INSERT INTO tenant_provider_credentials (id, org_provider_id, ciphertext, iv, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_provider_id) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, updated_at = excluded.updated_at`
  )
    .bind(crypto.randomUUID(), id, ciphertext, iv, now, now)
    .run();

  // Do NOT return ciphertext/iv/plaintext — only a configured flag + timestamp.
  return json({ success: true, data: { id: provider.id, hasCredential: true, updatedAt: now } });
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

async function deleteOrgProvider(env: Env, ctx: Identity, id: string): Promise<Response> {
  const loaded = await loadProviderForWrite(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  // tenant_provider_credentials + org_provider_models cascade on delete.
  await env.DB.prepare('DELETE FROM org_providers WHERE id = ?').bind(id).run();
  return json({ success: true });
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

async function addProviderModel(
  env: Env,
  ctx: Identity,
  providerId: string,
  request: Request
): Promise<Response> {
  const loaded = await loadProviderForWrite(env, ctx, providerId);
  if (loaded instanceof Response) return loaded;
  const { provider } = loaded;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const name = asText(body.name, 'name', 80);
  const model = asText(body.model, 'model', 200);
  const isDefault = asBool(body.isDefault) ?? false;
  const endpoint = asEndpoint(body.endpoint);
  if (endpoint === null) return failure('endpoint must be "responses" or "chat-completions".', 400);

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  // Clear sibling defaults BEFORE inserting so the new default is not reset by
  // its own group's clear (grouped by provider, which is single scope/owner).
  if (isDefault) await clearSiblingDefaults(env, provider);
  try {
    await env.DB.prepare(
      'INSERT INTO org_provider_models (id, org_provider_id, name, model, endpoint, is_active, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)'
    )
      .bind(id, providerId, name, model, endpoint ?? null, Number(isDefault), now, now)
      .run();
  } catch (error) {
    if (error instanceof Error && error.message.includes('UNIQUE')) {
      return failure('This model already exists on this provider.', 409);
    }
    throw error;
  }
  return json(
    { success: true, data: (await loadModels(env, providerId)).find((m) => m.id === id) },
    201
  );
}

/** Clear is_default on all sibling models of the same scope/owner group. */
async function clearSiblingDefaults(env: Env, provider: OrgProviderRow): Promise<void> {
  // All models under the same provider (a provider is single-scope/owner), so
  // clearing within the provider's own model set is sufficient.
  await env.DB.prepare('UPDATE org_provider_models SET is_default = 0 WHERE org_provider_id = ?')
    .bind(provider.id)
    .run();
}

async function loadModelForWrite(
  env: Env,
  ctx: Identity,
  modelId: string
): Promise<{ model: OrgProviderModelRow; provider: OrgProviderRow } | Response> {
  const model = await env.DB.prepare(
    `SELECT id, org_provider_id AS orgProviderId, name, model, endpoint, is_active AS isActive,
            is_default AS isDefault, created_at AS createdAt, updated_at AS updatedAt
       FROM org_provider_models WHERE id = ? LIMIT 1`
  )
    .bind(modelId)
    .first<OrgProviderModelRow>();
  if (!model) return failure('Model not found.', 404);
  const provider = await env.DB.prepare(
    `SELECT id, org_id AS orgId, scope, owner_user_id AS ownerUserId, name,
            provider_type AS providerType, base_url AS baseUrl,
            native_provider_slug AS nativeProviderSlug, is_active AS isActive,
            created_at AS createdAt, updated_at AS updatedAt FROM org_providers WHERE id = ?`
  )
    .bind(model.orgProviderId)
    .first<OrgProviderRow>();
  if (!provider) return failure('Model not found.', 404);
  if (!(await canManageProvider(env, ctx, provider)))
    return failure('You are not allowed to manage this model.', 403);
  return { model, provider };
}

async function patchProviderModel(
  env: Env,
  ctx: Identity,
  modelId: string,
  request: Request
): Promise<Response> {
  const loaded = await loadModelForWrite(env, ctx, modelId);
  if (loaded instanceof Response) return loaded;
  const { model, provider } = loaded;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const name = asText(body.name, 'name', 80, false) ?? model.name;
  const isActive = asBool(body.isActive) ?? Boolean(model.isActive);
  let isDefault = body.isDefault === undefined ? Boolean(model.isDefault) : Boolean(body.isDefault);
  const endpoint = body.endpoint === undefined ? model.endpoint : asEndpoint(body.endpoint);
  if (endpoint === null) return failure('endpoint must be "responses" or "chat-completions".', 400);

  const now = new Date().toISOString();
  if (isDefault) {
    await clearSiblingDefaults(env, provider);
  } else if (Boolean(model.isDefault) && body.isDefault === false) {
    isDefault = false;
  }
  await env.DB.prepare(
    'UPDATE org_provider_models SET name = ?, endpoint = ?, is_active = ?, is_default = ?, updated_at = ? WHERE id = ?'
  )
    .bind(name, endpoint ?? null, Number(isActive), Number(isDefault), now, modelId)
    .run();
  return json({
    success: true,
    data: (await loadModels(env, provider.id)).find((m) => m.id === modelId)
  });
}

async function deleteProviderModel(env: Env, ctx: Identity, modelId: string): Promise<Response> {
  const loaded = await loadModelForWrite(env, ctx, modelId);
  if (loaded instanceof Response) return loaded;
  const { provider } = loaded;
  await env.DB.prepare('DELETE FROM org_provider_models WHERE id = ?').bind(modelId).run();
  return json({ success: true });
}

// ---------------------------------------------------------------------------
// Fetch remote model list (pre-creation helper)
// ---------------------------------------------------------------------------

/**
 * SSRF guard for the outbound /models probe. The gateway will call this
 * base URL for inference anyway once the provider is saved, so this adds
 * no new capability — it only blocks the never-legitimate targets:
 * loopback, link-local (incl. cloud metadata 169.254.169.254), and
 * non-http(s) schemes. Private LAN ranges stay allowed (self-hosted
 * Ollama/LiteLLM on the tailnet is a first-class setup).
 */
function fetchModelsTargetError(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'baseUrl must be a valid http(s) URL.';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'baseUrl must be a valid http(s) URL.';
  }
  if (url.username || url.password) return 'baseUrl must not embed credentials.';
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost'))
    return 'baseUrl must not target localhost.';
  if (host === '0.0.0.0' || host === '::') return 'baseUrl must not target the wildcard address.';
  // IPv4 literal checks (decimal dots; hex/octal-encoded literals are
  // rejected by URL parsing into non-numeric hosts and fail closed below).
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return 'baseUrl host is not a valid IP address.';
    const [a, b] = octets;
    if (a === 127) return 'baseUrl must not target loopback.';
    if (a === 169 && b === 254) return 'baseUrl must not target link-local addresses.';
    if (a === 0) return 'baseUrl must not target the wildcard address.';
  }
  // IPv6 loopback / unspecified (compressed and expanded forms).
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::ffff:127.0.0.1') {
    return 'baseUrl must not target loopback.';
  }
  return null;
}

/**
 * POST /api/org-providers/fetch-models — probe an OpenAI-compatible
 * `/models` endpoint and return its model ids so the connect form can
 * offer a picker instead of free-text input. No persistence, no credential
 * storage: the caller passes baseUrl (+ optional apiKey) explicitly.
 * Any signed-in org member may call it (personal providers need it too).
 */
async function fetchProviderModels(env: Env, ctx: Identity, request: Request): Promise<Response> {
  void env;
  void ctx;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
  const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  if (!baseUrl) return failure('baseUrl is required.', 400);
  const shapeError = providerBaseUrlError(baseUrl);
  if (shapeError) return failure(shapeError, 400);
  const targetError = fetchModelsTargetError(baseUrl);
  if (targetError) return failure(targetError, 400);
  const apiKey =
    typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let upstream: Response;
  try {
    upstream = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    return failure(
      error instanceof Error && error.name === 'AbortError'
        ? 'The provider did not answer within 15 seconds.'
        : `Could not reach the provider: ${error instanceof Error ? error.message : String(error)}`,
      502
    );
  } finally {
    clearTimeout(timer);
  }
  if (!upstream.ok) {
    return failure(
      `The provider answered with HTTP ${upstream.status}. Check the base URL (and API key).`,
      502
    );
  }
  let payload: unknown;
  try {
    payload = await upstream.json();
  } catch {
    return failure('The provider did not return JSON for /models.', 502);
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return failure('The provider /models response has no data array.', 502);
  const models = data
    .filter((entry): entry is { id: unknown } => !!entry && typeof entry === 'object')
    .map((entry) =>
      typeof (entry as { id?: unknown }).id === 'string' ? (entry as { id: string }).id : ''
    )
    .filter((id) => !!id)
    .slice(0, 500);
  return json({ success: true, data: { models } });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export async function handleOrgProviders(
  env: Env,
  ctx: Identity,
  request: Request,
  path: string
): Promise<Response> {
  // Exact pre-creation helper (no provider id yet): must precede the
  // `:id` matcher below or 'fetch-models' parses as a provider id.
  if (path === '/api/org-providers/fetch-models') {
    if (request.method === 'POST') return fetchProviderModels(env, ctx, request);
    return failure('Unsupported org-provider operation.', 405);
  }
  const providerMatch = path.match(/^\/api\/org-providers\/([^/]+)\/(credential|models)$/);
  if (providerMatch) {
    const id = decodeURIComponent(providerMatch[1]);
    const sub = providerMatch[2];
    if (sub === 'credential' && request.method === 'PUT')
      return rotateOrgProviderCredential(env, ctx, id, request);
    if (sub === 'models' && request.method === 'POST')
      return addProviderModel(env, ctx, id, request);
    return failure('Unsupported org-provider operation.', 405);
  }
  const providerSingleMatch = path.match(/^\/api\/org-providers\/([^/]+)$/);
  if (providerSingleMatch) {
    const id = decodeURIComponent(providerSingleMatch[1]);
    if (request.method === 'PATCH') return patchOrgProvider(env, ctx, id, request);
    if (request.method === 'DELETE') return deleteOrgProvider(env, ctx, id);
    return failure('Unsupported org-provider operation.', 405);
  }
  const modelMatch = path.match(/^\/api\/org-provider-models\/([^/]+)$/);
  if (modelMatch) {
    const id = decodeURIComponent(modelMatch[1]);
    if (request.method === 'PATCH') return patchProviderModel(env, ctx, id, request);
    if (request.method === 'DELETE') return deleteProviderModel(env, ctx, id);
    return failure('Unsupported org-provider-model operation.', 405);
  }
  if (path === '/api/org-providers') {
    if (request.method === 'GET') return listOrgProviders(env, ctx, new URL(request.url));
    if (request.method === 'POST') return createOrgProvider(env, ctx, request);
    return failure('Unsupported org-provider operation.', 405);
  }
  return failure('Org provider endpoint not found.', 404);
}
