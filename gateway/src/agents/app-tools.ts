/**
 * Unified App artifact agent runners (Batch App-3).
 *
 * `render_app` / `get_app_spec` / `patch_app` are the dialogue-side
 * constructor/reader/editor for the single `apps` output artifact — the
 * replacement for the frozen `render_dashboard` / `create_dashboard_from_spec`
 * creation path. Persistence and permission gating reuse the REST write path
 * (`../api/apps`) so dialogue-created and UI-created apps share one code
 * path, one version protocol, and one audit trail.
 *
 * Data rule (same as charts.ts: no second execution pipeline): v1 App
 * creation carries an inline snapshot. The model runs `run_select_query`
 * (or a metric tool) FIRST and embeds the returned rows as
 * `spec.data.snapshot`; this runner validates and persists, it never
 * executes SQL itself. `data.queries` refs are stored for future replay.
 */

import {
  appendAppDraftVersion,
  canMutateApp,
  createAppWithVersion,
  loadVisibleApp
} from '../api/apps';
import { parseAppSpec, type AppKind, type AppSpec } from './app-spec';
import type { Env, Identity } from '../types';

export interface RenderAppResult extends Record<string, unknown> {
  ok: boolean;
  appId?: string;
  versionNo?: number;
  title?: string;
  kind?: AppKind;
  spec?: AppSpec;
  error?: string;
}

/**
 * Create a new App from a full spec object. The spec must already contain
 * its data (inline snapshot) — see the module header. Returns the persisted
 * v1 draft; the caller links it into the thread workspace via
 * recordAgentToolItems (ref `app:<id>`).
 */
export async function runRenderApp(
  env: Env,
  ctx: Identity,
  sessionId: string | undefined,
  args: Record<string, unknown>
): Promise<RenderAppResult> {
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  const kind = typeof args.kind === 'string' ? args.kind : '';
  if (!title) return { ok: false, error: 'title is required.' };
  if (kind !== 'chart' && kind !== 'dashboard' && kind !== 'custom') {
    return { ok: false, error: "kind must be one of 'chart', 'dashboard', 'custom'." };
  }
  if (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) {
    return {
      ok: false,
      error:
        'spec must be an object (AppSpec with source HTML; run run_select_query first and embed rows as data.snapshot).'
    };
  }
  try {
    const created = await createAppWithVersion(env, ctx, {
      title,
      kind,
      spec: args.spec,
      threadId: sessionId ?? null
    });
    return {
      ok: true,
      appId: created.id,
      versionNo: created.versionNo,
      title,
      kind,
      spec: created.spec
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Failed to create app.' };
  }
}

export interface GetAppSpecResult extends Record<string, unknown> {
  ok: boolean;
  appId?: string;
  title?: string;
  spec?: unknown;
  baseVersion?: number | null;
  readOnly?: boolean;
  publishedVersionNo?: number | null;
  guidance?: string;
  error?: string;
}

/** Read an app as an editable spec (mirrors runGetDashboardSpec). */
export async function runGetAppSpec(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<GetAppSpecResult> {
  const appId = typeof args.appId === 'string' ? args.appId : '';
  if (!appId) return { ok: false, error: 'appId is required.' };
  const rp = await loadVisibleApp(env, ctx, appId);
  if (rp instanceof Response) return { ok: false, error: 'App not found.' };
  const orgId = ctx.organizationId ?? ctx.orgId;
  const editable = await canMutateApp(env, ctx, rp);
  const row = await env.DB.prepare(
    'SELECT title, spec_json AS specJson, published_version_id AS publishedVersionId FROM apps WHERE id = ? AND org_id = ?'
  )
    .bind(appId, orgId)
    .first<{ title: string; specJson: string; publishedVersionId: string | null }>();
  if (!row) return { ok: false, error: 'App not found.' };
  let spec: unknown;
  try {
    spec = JSON.parse(row.specJson);
  } catch {
    return { ok: false, error: 'Stored app spec is corrupt.' };
  }
  if (!editable) {
    let publishedVersionNo: number | null = null;
    if (row.publishedVersionId) {
      const pub = await env.DB.prepare('SELECT version_no AS v FROM app_versions WHERE id = ?')
        .bind(row.publishedVersionId)
        .first<{ v: number }>();
      publishedVersionNo = pub?.v ?? null;
    }
    return {
      ok: true,
      appId,
      title: row.title,
      spec,
      baseVersion: null,
      readOnly: true,
      publishedVersionNo,
      guidance:
        'This app is read-only for you (viewer). You may describe it, but do not call patch_app — it will be rejected. Ask the owner to edit or publish.'
    };
  }
  const tip = await env.DB.prepare(
    'SELECT COALESCE(MAX(version_no), 0) AS maxNo FROM app_versions WHERE app_id = ?'
  )
    .bind(appId)
    .first<{ maxNo: number }>();
  return { ok: true, appId, title: row.title, spec, baseVersion: tip?.maxNo ?? 0, readOnly: false };
}

export interface PatchAppResult extends Record<string, unknown> {
  ok: boolean;
  appId?: string;
  versionNo?: number;
  spec?: AppSpec;
  stale?: boolean;
  baseVersion?: number;
  error?: string;
}

/** Append a new draft version (mirrors runPatchDashboard's stale contract). */
export async function runPatchApp(
  env: Env,
  ctx: Identity,
  args: Record<string, unknown>
): Promise<PatchAppResult> {
  const appId = typeof args.appId === 'string' ? args.appId : '';
  if (!appId) return { ok: false, error: 'appId is required.' };
  if (
    typeof args.baseVersion !== 'number' ||
    !Number.isInteger(args.baseVersion) ||
    args.baseVersion < 1
  ) {
    return { ok: false, error: 'baseVersion must be a positive integer from get_app_spec.' };
  }
  if (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) {
    return { ok: false, error: 'spec must be the complete new AppSpec object.' };
  }
  const rp = await loadVisibleApp(env, ctx, appId);
  if (rp instanceof Response) return { ok: false, error: 'App not found.' };
  if (!(await canMutateApp(env, ctx, rp))) {
    return { ok: false, error: 'Only the resource owner or an org admin can edit apps.' };
  }
  try {
    const { versionNo, parsed } = await appendAppDraftVersion(
      env,
      ctx,
      appId,
      args.spec,
      args.baseVersion
    );
    // Re-validate the full object through the canonical schema so the
    // tool result never carries a shape the renderer cannot parse.
    const checked = parseAppSpec({ ...parsed, kind: parsed.kind, title: parsed.title });
    return { ok: true, appId, versionNo, spec: checked };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update app.';
    if (message.startsWith('STALE:')) {
      const current = await runGetAppSpec(env, ctx, { appId });
      return {
        ok: false,
        stale: true,
        appId,
        baseVersion:
          typeof current.baseVersion === 'number'
            ? current.baseVersion
            : (args.baseVersion as number),
        spec: current.spec as AppSpec | undefined,
        error:
          'The draft moved underneath you: take the returned spec, rebase your change, and retry.'
      };
    }
    return { ok: false, error: message };
  }
}
