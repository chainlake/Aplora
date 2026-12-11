import { requireOrganizationAdmin } from '../auth/organization-admin';
import { failure, json } from '../lib/http';
import type { Env, Identity } from '../types';

interface SharedModelRow {
  id: string;
  name: string;
  provider: string;
  providerAlias: string | null;
  providerModelId: string | null;
  model: string;
  enabled: number;
  isDefault: number;
  createdAt: string;
  updatedAt: string;
}

function asText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new Error(`${label} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function asOptionalBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

async function sharedModels(env: Env): Promise<SharedModelRow[]> {
  const rows = await env.DB.prepare(
    'SELECT id, name, provider, provider_alias AS providerAlias, provider_model_id AS providerModelId, model, enabled, is_default AS isDefault, created_at AS createdAt, updated_at AS updatedAt FROM ai_shared_models ORDER BY is_default DESC, name'
  ).all<SharedModelRow>();
  return rows.results;
}

async function setSharedDefault(env: Env, id: string): Promise<void> {
  await env.DB.prepare('UPDATE ai_shared_models SET is_default = 0').run();
  await env.DB.prepare('UPDATE ai_shared_models SET is_default = 1 WHERE id = ?').bind(id).run();
}

async function handleSharedModels(env: Env, ctx: Identity, request: Request): Promise<Response> {
  if (request.method === 'GET') return json({ success: true, data: await sharedModels(env) });
  requireOrganizationAdmin(ctx);
  if (request.method !== 'POST') return failure('Unsupported shared model operation.', 405);
  const body = (await request.json()) as Record<string, unknown>;
  const name = asText(body.name, 'name', 80);
  const rawProviderModelId =
    typeof body.providerModelId === 'string' ? body.providerModelId.trim() : null;
  const rawOrgProviderModelId =
    typeof body.orgProviderModelId === 'string' ? body.orgProviderModelId.trim() : null;
  if (!rawProviderModelId && !rawOrgProviderModelId)
    return failure('providerModelId or orgProviderModelId is required.', 400);
  let provider: string,
    model: string,
    providerAlias: string | null = null;
  let resolvedProviderModelId: string | null = null;
  if (rawProviderModelId) {
    const pm = await env.DB.prepare(
      'SELECT m.model, p.slug AS provider, p.credential_alias AS providerAlias FROM ai_provider_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.id = ? AND m.is_active = 1 AND p.is_active = 1'
    )
      .bind(rawProviderModelId)
      .first<{ model: string; provider: string; providerAlias: string | null }>();
    if (!pm) return failure('The selected provider model is unavailable.', 404);
    provider = pm.provider;
    model = pm.model;
    providerAlias = pm.providerAlias;
    resolvedProviderModelId = rawProviderModelId;
  } else {
    const opm = await env.DB.prepare(
      'SELECT m.model, p.name AS provider FROM org_provider_models m JOIN org_providers p ON p.id = m.org_provider_id WHERE m.id = ?'
    )
      .bind(rawOrgProviderModelId)
      .first<{ model: string; provider: string }>();
    if (!opm) return failure('The selected org provider model is unavailable.', 404);
    provider = opm.provider;
    model = opm.model;
  }
  const enabled = asOptionalBoolean(body.enabled, true);
  const existing = await env.DB.prepare('SELECT id FROM ai_shared_models LIMIT 1').first<{
    id: string;
  }>();
  const isDefault = asOptionalBoolean(body.isDefault, false) || !existing;
  if (isDefault && !enabled) return failure('The default model must be enabled.');
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO ai_shared_models (id, name, provider, provider_alias, provider_model_id, model, enabled, is_default, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(
        id,
        name,
        provider,
        providerAlias,
        resolvedProviderModelId,
        model,
        Number(enabled),
        Number(isDefault),
        ctx.sub,
        now,
        now
      )
      .run();
  } catch (error) {
    if (error instanceof Error && error.message.includes('UNIQUE'))
      return failure('This provider and model are already registered.', 409);
    throw error;
  }
  if (isDefault) await setSharedDefault(env, id);
  return json(
    { success: true, data: (await sharedModels(env)).find((item) => item.id === id) },
    201
  );
}

async function handleSharedModel(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  requireOrganizationAdmin(ctx);
  const current = await env.DB.prepare(
    'SELECT id, name, provider, provider_alias AS providerAlias, provider_model_id AS providerModelId, model, enabled, is_default AS isDefault, created_at AS createdAt, updated_at AS updatedAt FROM ai_shared_models WHERE id = ?'
  )
    .bind(id)
    .first<SharedModelRow>();
  if (!current) return failure('Shared model not found.', 404);
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM ai_shared_models WHERE id = ?').bind(id).run();
    if (current.isDefault) {
      const next = await env.DB.prepare(
        'SELECT id FROM ai_shared_models WHERE enabled = 1 ORDER BY name LIMIT 1'
      ).first<{ id: string }>();
      if (next) await setSharedDefault(env, next.id);
    }
    return json({ success: true });
  }
  if (request.method !== 'PATCH') return failure('Unsupported shared model operation.', 405);
  const body = (await request.json()) as Record<string, unknown>;
  const name = body.name === undefined ? current.name : asText(body.name, 'name', 80);
  // The routing key (`model`) is editable so a provider-model id change
  // can propagate here instead of stranding the shared entry on a stale
  // snapshot. UNIQUE(provider, model) still applies -- a colliding value
  // 409s below rather than merging two entries.
  const model = body.model === undefined ? current.model : asText(body.model, 'model', 160);
  const enabled = asOptionalBoolean(body.enabled, Boolean(current.enabled));
  const isDefault = asOptionalBoolean(body.isDefault, Boolean(current.isDefault));
  if (isDefault && !enabled) return failure('The default model must be enabled.');
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      'UPDATE ai_shared_models SET name = ?, enabled = ?, is_default = ?, model = ?, updated_at = ? WHERE id = ?'
    )
      .bind(name, Number(enabled), Number(isDefault), model, now, id)
      .run();
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    const message = error instanceof Error ? error.message : '';
    if (code === '23505' || /unique|duplicate/i.test(message)) {
      return failure('This provider and model are already registered.', 409);
    }
    throw error;
  }
  if (isDefault) await setSharedDefault(env, id);
  return json({ success: true, data: (await sharedModels(env)).find((item) => item.id === id) });
}

async function handleOrganizationModels(
  env: Env,
  ctx: Identity,
  request: Request
): Promise<Response> {
  const organizationId = ctx.organizationId;
  if (!organizationId) return failure('Select an organization to view its model policy.', 400);
  if (request.method === 'GET') {
    const rows =
      await env.DB.prepare(`SELECT m.id, m.name, m.provider, m.model, m.enabled AS sharedEnabled, m.is_default AS sharedDefault, s.enabled AS organizationEnabled, s.is_default AS organizationDefault
      FROM ai_shared_models m LEFT JOIN ai_organization_model_settings s ON s.model_id = m.id AND s.organization_id = ?
      ORDER BY m.is_default DESC, m.name`)
        .bind(organizationId)
        .all();
    return json({ success: true, data: rows.results });
  }
  if (request.method !== 'PUT') return failure('Unsupported organization model operation.', 405);
  requireOrganizationAdmin(ctx);
  const body = (await request.json()) as Record<string, unknown>;
  const modelId = asText(body.modelId, 'modelId', 100);
  const model = await env.DB.prepare('SELECT id FROM ai_shared_models WHERE id = ? AND enabled = 1')
    .bind(modelId)
    .first();
  if (!model) return failure('The shared model is unavailable.', 404);
  const enabled = asOptionalBoolean(body.enabled, true);
  const isDefault = asOptionalBoolean(body.isDefault, false);
  if (isDefault && !enabled) return failure('The default model must be enabled.');
  const now = new Date().toISOString();
  const upsert =
    env.DB.prepare(`INSERT INTO ai_organization_model_settings (organization_id, model_id, enabled, is_default, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(organization_id, model_id) DO UPDATE SET enabled = excluded.enabled, is_default = excluded.is_default, updated_by = excluded.updated_by, updated_at = excluded.updated_at`).bind(
      organizationId,
      modelId,
      Number(enabled),
      Number(isDefault),
      ctx.sub,
      now
    );
  if (isDefault) {
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE ai_organization_model_settings SET is_default = 0 WHERE organization_id = ?'
      ).bind(organizationId),
      upsert
    ]);
  } else {
    await upsert.run();
  }
  return handleOrganizationModels(env, ctx, new Request(request.url, { method: 'GET' }));
}

export async function handleAiSettings(
  env: Env,
  ctx: Identity,
  request: Request,
  path: string
): Promise<Response> {
  if (path === '/api/ai-settings/shared-models') return handleSharedModels(env, ctx, request);
  const sharedMatch = path.match(/^\/api\/ai-settings\/shared-models\/([^/]+)$/);
  if (sharedMatch) return handleSharedModel(env, ctx, decodeURIComponent(sharedMatch[1]), request);
  if (path === '/api/ai-settings/organization-models')
    return handleOrganizationModels(env, ctx, request);
  return failure('AI Settings endpoint not found.', 404);
}
