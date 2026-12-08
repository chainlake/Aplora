// Semantic Model API — Batch 1 (Model layer).
//
// A semantic_model wraps a `data_connections` row (by `data_connection_id`)
// and declares the table/view it exposes plus its dimensions, primary key and
// time column. It is a *derived* resource: its visibility scope must never
// exceed the scope of the data source it wraps (permission-model §3.2 /
// §6 invariant 1). That invariant is enforced two ways, both reusing existing
// infrastructure rather than new code:
//   - At create/PATCH time in `scopeTooHighError` (mirrors saved_queries).
//   - At promotion-request time via the registered guard in
//     src/api/semantic-model-permission-guard.ts (mirrors saved_query).
//
// `base_table` may be either a plain `db.schema.table` reference or a
// read-only SELECT/WITH SQL expression (view / CTE). The SQL form is validated
// through the existing read-only whitelist in src/sql/policy.ts (the same
// module that gates query execution) — we do NOT write a second validator.
//
// CRUD surface:
//   POST   /api/models                  create
//   GET    /api/models                  list (org-scoped, canView)
//   GET    /api/models/:id              detail
//   PATCH  /api/models/:id              update (dimensions_json, base_table re-check, …)
//   DELETE /api/models/:id              delete (with extensible dependency check)
//   GET    /api/models/:id/dependents   count referencing resources (extensibility point)
//   PATCH  /api/permissions/resources/semantic_model/:id/shared-with   sharing
//
// Scope changes go through the generic promotion-request flow
// (/api/permissions/promotion-requests), NOT through PATCH, so the audit
// trail and the guard stay in one place.

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import {
  canMutateResource,
  canPromoteScope,
  canView,
  getResourcePermission,
  updateSharedWith,
  upsertResourcePermission,
  userCanCreateOrgLevelResource
} from '../permissions';
import { registerDataConnectionDependentChecker } from './data-connections';
import { isPlainTableRef, readOnlySql } from '../sql/policy';
import type { Env, Identity } from '../types';
import { WORKSPACE_DATASETS_CONNECTION_ID, loadWorkspaceDatasetCatalog } from './workspace-dataset-query';
import type { ResourcePermission, Scope } from '../permissions/types';

// ---------------------------------------------------------------------------
// Row / response shapes
// ---------------------------------------------------------------------------

export interface SemanticModelRow {
  id: string;
  org_id: string;
  data_connection_id: string;
  name: string;
  base_table: string;
  primary_key: string | null;
  time_column: string | null;
  dimensions_json: string;
  source: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * Provenance of a model row: created by the Agent's `define_model` tool, or by
 * a user in the Model management UI. Display / audit metadata only — it has no
 * effect on visibility or mutation rules (see migration 0030).
 */
export type ModelSource = 'ai_agent' | 'manual';

export interface ModelDimension {
  name: string;
  column: string;
  type?: string;
  description?: string;
}

interface SemanticModelResponse {
  id: string;
  orgId: string;
  dataConnectionId: string;
  name: string;
  baseTable: string;
  primaryKey: string | null;
  timeColumn: string | null;
  dimensions: ModelDimension[];
  source: ModelSource;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  scope: string;
  sharedWithUsers: string[];
  /** Whether the current actor may edit/delete the model (computed per request). */
  canMutate: boolean;
  /** Derived from base_table: plain table reference vs read-only SELECT/WITH. */
  baseTableKind: 'table' | 'query';
}

interface PermissionBundle {
  rp: ResourcePermission | null;
}

export function parseDimensionsJson(value: string): ModelDimension[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as ModelDimension[]) : [];
  } catch {
    return [];
  }
}

/**
 * Narrow a stored or request-supplied `source` value to the union. Anything
 * that is not the literal 'manual' becomes 'ai_agent'. Used on both the create
 * path and the read path, which gives two properties: a caller cannot forge
 * Agent provenance by posting `source: 'ai_agent'` (or any other string), and
 * the Agent tools — which send no `source` at all — keep landing on 'ai_agent'.
 */
function normalizeSource(value: unknown): ModelSource {
  return value === 'manual' ? 'manual' : 'ai_agent';
}

function safeParseJsonArray(value: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function toClient(
  row: SemanticModelRow,
  bundle: PermissionBundle,
  canMutate: boolean
): SemanticModelResponse {
  const rp = bundle.rp;
  return {
    id: row.id,
    orgId: row.org_id,
    dataConnectionId: row.data_connection_id,
    name: row.name,
    baseTable: row.base_table,
    primaryKey: row.primary_key,
    timeColumn: row.time_column,
    dimensions: parseDimensionsJson(row.dimensions_json),
    source: normalizeSource(row.source),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    scope: rp?.scope ?? 'personal',
    sharedWithUsers: rp?.sharedWithUsers ?? [],
    canMutate,
    baseTableKind: isPlainTableRef(row.base_table.trim()) ? 'table' : 'query'
  };
}

// ---------------------------------------------------------------------------
// base_table validation (reuse the existing read-only SQL whitelist)
// ---------------------------------------------------------------------------

/**
 * Validate `base_table`. Returns an error message when invalid, or null when
 * the value is acceptable. A plain table reference is accepted as-is; a SQL
 * expression is validated through `readOnlySql` from src/sql/policy.ts — the
 * same whitelist that gates query execution, so we never write a second
 * validator. A statement containing DELETE/DROP/INSERT/UPDATE (or stacked `;`
 * statements) fails the leading `SELECT|WITH` check and is rejected here.
 */
export function validateBaseTable(baseTable: string): string | null {
  const trimmed = baseTable.trim();
  if (!trimmed) return 'base_table is required.';
  if (isPlainTableRef(trimmed)) return null;
  try {
    readOnlySql(trimmed, 1, 'chainlake_model_base');
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'base_table must be a read-only SELECT or WITH query.';
  }
}

/** Validate + normalize the dimensions payload. Returns error message or null. */
function validateDimensions(value: unknown): string | null {
  if (!Array.isArray(value)) return 'dimensions must be an array.';
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return 'Each dimension must be an object.';
    const dim = item as Record<string, unknown>;
    if (typeof dim.name !== 'string' || !dim.name.trim()) return 'Each dimension requires a non-empty "name".';
    if (typeof dim.column !== 'string' || !dim.column.trim()) return 'Each dimension requires a non-empty "column".';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Data source resolution + derived-scope enforcement
// ---------------------------------------------------------------------------

interface DataSourceRef {
  orgId: string;
  rp: ResourcePermission | null;
}

/**
 * Resolve a `data_connection_id` to its org membership (for the cross-org
 * check) and its resource_permissions row (for the scope invariant + the
 * "you may only model a data source you can see" rule). Returns null when the
 * connection does not exist.
 */
async function loadDataSource(
  env: Env,
  dataConnectionId: string,
  ctx?: Identity
): Promise<DataSourceRef | null> {
  if (dataConnectionId === WORKSPACE_DATASETS_CONNECTION_ID) {
    if (!ctx) return null;
    const catalog = await loadWorkspaceDatasetCatalog(env, ctx);
    if (catalog.versions.size === 0) return null;
    return { orgId: ctx.organizationId ?? ctx.orgId, rp: null };
  }
  const dc = await env.DB.prepare(
    'SELECT org_id AS orgId FROM data_connections WHERE id = ? LIMIT 1'
  )
    .bind(dataConnectionId)
    .first<{ orgId: string }>();
  if (!dc) return null;
  const rp = await getResourcePermission(env, 'data_source', dataConnectionId);
  return { orgId: dc.orgId, rp };
}

/**
 * Reject a requested scope that would exceed the associated data source's
 * scope (docs §3.2 / §6 invariant 1). Returns an error message to surface, or
 * null when the scope is acceptable. A model always has a data_connection_id,
 * so an unknown base source is refused for any non-personal scope.
 */
async function scopeTooHighError(
  env: Env,
  dataConnectionId: string | null,
  targetScope: Scope
): Promise<string | null> {
  if (!dataConnectionId) {
    return 'This model is not associated with a data source, so its visibility cannot be raised. Associate it with a data connection first.';
  }
  if (dataConnectionId === WORKSPACE_DATASETS_CONNECTION_ID) return null;
  const base = await getResourcePermission(env, 'data_source', dataConnectionId);
  if (!base) {
    return 'This model is associated with a data source that is not recorded, so its visibility cannot be raised.';
  }
  // `canPromoteScope` compares the target against the base only; a synthetic
  // permission carrying the target scope satisfies its signature.
  const derived: ResourcePermission = {
    id: '',
    resourceType: 'semantic_model',
    resourceId: dataConnectionId,
    orgId: base.orgId,
    ownerUserId: base.ownerUserId,
    scope: targetScope,
    sharedWithUsers: [],
    promotedBy: null,
    promotedAt: null,
    createdAt: '',
    updatedAt: ''
  };
  if (!canPromoteScope(derived, base, targetScope)) {
    return `This model wraps a ${base.scope} data source, so it cannot be set to ${targetScope} scope. A model's visibility can never exceed its data source's.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Mutation authorization -- thin wrapper around the shared canMutateResource
// (docs/chainlake-permission-model.md §3.4 / §4). Kept as its own exported
// name since call sites throughout this file already reference
// `canMutateModel`.
// ---------------------------------------------------------------------------

export async function canMutateModel(env: Env, ctx: Identity, rp: ResourcePermission): Promise<boolean> {
  return canMutateResource(ctx, rp);
}

// ---------------------------------------------------------------------------
// Dependency-check registry (extensibility point for Batch 2 / metrics)
// ---------------------------------------------------------------------------

// Batch 2 will introduce a `metrics` table that references semantic_models.
// Rather than hard-coding "delete always succeeds" or prematurely building the
// metrics table here, we expose a registration point: each future dependent
// resource type registers a checker, and DELETE refuses when any checker
// reports references. This keeps the delete handler open for extension without
// modification (open/closed), and leaves the metrics table's creation to Batch 2.

export interface ModelDependentResult {
  resourceType: string;
  count: number;
}

type ModelDependentChecker = (env: Env, modelId: string) => Promise<ModelDependentResult>;

const modelDependentCheckers: ModelDependentChecker[] = [];

/**
 * Register a checker that reports how many resources of a given type depend on
 * a semantic model. Called by Batch 2 (metrics) and any later feature that
 * builds on semantic_models. Idempotent per checker instance is the caller's
 * responsibility; this module only stores what it is given.
 */
export function registerSemanticModelDependentChecker(checker: ModelDependentChecker): void {
  modelDependentCheckers.push(checker);
}

/** Test-only escape hatch: forget all registered dependent checkers. */
export function __resetModelDependentCheckersForTesting(): void {
  modelDependentCheckers.length = 0;
}

/**
 * Aggregate dependent counts across all registered checkers. Returns the total
 * and a per-type breakdown for user-facing messaging. With no registered
 * checkers (the Batch 1 state) it always reports zero dependents.
 */
export async function getSemanticModelDependents(
  env: Env,
  modelId: string
): Promise<{ total: number; byType: ModelDependentResult[] }> {
  const byType: ModelDependentResult[] = [];
  for (const checker of modelDependentCheckers) {
    const result = await checker(env, modelId);
    if (result && result.count > 0) byType.push(result);
  }
  const total = byType.reduce((sum, r) => sum + r.count, 0);
  return { total, byType };
}

/**
 * Register a dependent checker with the `registerDataConnectionDependentChecker`
 * extension point so a data connection still referenced by a Semantic Model
 * cannot be deleted (the connection's DELETE handler refuses with 409). Models
 * reference their connection by `data_connection_id` (an application-validated
 * reference, not a DB FK — see migration 0025), so the database cannot block the
 * delete; this hook supplies the application-level guard. Mirrors
 * `ensureMetricModelDependencyRegistered` in src/api/metrics.ts. Wired via
 * `ensureSemanticModelConnectionDependencyRegistered()` at module load in
 * index.ts.
 */
export function ensureSemanticModelConnectionDependencyRegistered(): void {
  registerDataConnectionDependentChecker(async (env, connectionId) => {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM semantic_models WHERE data_connection_id = ?')
      .bind(connectionId)
      .first<{ c: number }>();
    return { resourceType: 'semantic_model', count: row?.c ?? 0 };
  });
}

// ---------------------------------------------------------------------------
// Routing entry points
// ---------------------------------------------------------------------------

export async function handleModels(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (request.method === 'GET') return listModels(env, ctx, url);
  if (request.method === 'POST') return createModel(env, ctx, request);
  return failure('Method not allowed', 405);
}

export async function handleModel(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleModel(env, ctx, id);
  if (loaded instanceof Response) return loaded;
  const { row, rp } = loaded;

  if (request.method === 'GET') {
    return json({
      success: true,
      data: toClient(row, { rp }, await canMutateModel(env, ctx, rp))
    });
  }

  if (request.method === 'PATCH') {
    if (!(await canMutateModel(env, ctx, rp!))) {
      return failure('Only the resource owner or an org admin can modify this model.', 403);
    }
    return updateModel(env, ctx, id, row, rp!, request);
  }

  if (request.method === 'DELETE') {
    if (!(await canMutateModel(env, ctx, rp!))) {
      return failure('Only the resource owner or an org admin can delete this model.', 403);
    }
    return deleteModel(env, ctx, id);
  }

  return failure('Method not allowed', 405);
}

export async function handleModelDependents(
  env: Env,
  ctx: Identity,
  request: Request,
  modelId: string
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleModel(env, ctx, modelId);
  if (loaded instanceof Response) return loaded;
  const { total, byType } = await getSemanticModelDependents(env, modelId);
  return json({ success: true, data: { count: total, byType } });
}

export async function handleModelSharedWith(
  env: Env,
  ctx: Identity,
  resourceId: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  let body: { sharedWithUsers?: string[] };
  try {
    body = (await request.json()) as { sharedWithUsers?: string[] };
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const rp = await getResourcePermission(env, 'semantic_model', resourceId);
  if (!rp || rp.orgId !== orgId) return failure('Resource not found.', 404);

  if (!(await canMutateModel(env, ctx, rp))) {
    return failure('Only the resource owner or an org admin can change sharing.', 403);
  }

  const updated = await updateSharedWith(env, 'semantic_model', resourceId, {
    users: Array.isArray(body.sharedWithUsers) ? body.sharedWithUsers : null,
    actorUserId: ctx.sub
  });

  return json({ success: true, data: updated });
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

const MODEL_SELECT = `SELECT id, org_id AS org_id,
       data_connection_id AS data_connection_id, name, base_table AS base_table,
       primary_key AS primary_key, time_column AS time_column,
       dimensions_json AS dimensions_json, source, created_by AS created_by,
       created_at AS created_at, updated_at AS updated_at
  FROM semantic_models`;

export interface VisibleModelRow {
  row: SemanticModelRow;
  rp: ResourcePermission;
  canMutate: boolean;
}

/**
 * Every semantic model the actor can view, with its effective permission and
 * the actor-specific `canMutate` flag. Extracted from the list handler so the
 * relationship layer can reuse the exact same visibility rule without N+1
 * permission lookups.
 */
export async function listVisibleModelRows(env: Env, ctx: Identity): Promise<VisibleModelRow[]> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  const rows = await env.DB.prepare(`${MODEL_SELECT} WHERE org_id = ? ORDER BY updated_at DESC`)
    .bind(orgId)
    .all<SemanticModelRow>();

  const candidateIds = rows.results.map((r) => r.id);
  const rpById = new Map<string, ResourcePermission>();
  if (candidateIds.length > 0) {
    const placeholders = candidateIds.map(() => '?').join(',');
    const rpRows = await env.DB.prepare(
      `SELECT id, resource_type AS resourceType, resource_id AS resourceId, org_id AS orgId,
              owner_user_id AS ownerUserId,
              scope, shared_with_users AS sharedWithUsers,
              promoted_by AS promotedBy, promoted_at AS promotedAt,
              created_at AS createdAt, updated_at AS updatedAt
         FROM resource_permissions
        WHERE resource_type = 'semantic_model' AND resource_id IN (${placeholders})`
    )
      .bind(...candidateIds)
      .all<{
        id: string;
        resourceType: 'semantic_model';
        resourceId: string;
        orgId: string;
        ownerUserId: string;
        scope: Scope;
        sharedWithUsers: string;
        promotedBy: string | null;
        promotedAt: string | null;
        createdAt: string;
        updatedAt: string;
      }>();
    for (const rp of rpRows.results) {
      rpById.set(rp.resourceId, {
        id: rp.id,
        resourceType: rp.resourceType,
        resourceId: rp.resourceId,
        orgId: rp.orgId,
        ownerUserId: rp.ownerUserId,
        scope: rp.scope,
        sharedWithUsers: safeParseJsonArray(rp.sharedWithUsers),
        promotedBy: rp.promotedBy,
        promotedAt: rp.promotedAt,
        createdAt: rp.createdAt,
        updatedAt: rp.updatedAt
      });
    }
  }

  // Visibility must resolve the REAL org (`organizationId ?? orgId`): browser
  // identities carry the synthetic personal namespace in `ctx.orgId`
  // (`user:<sub>`), so comparing resource orgs against it hides every
  // org-scoped row even from members — while the same actor can still query
  // the underlying data source (which resolves correctly). Same fix as
  // `canMutateResource`.
  const view = {
    identity: { sub: ctx.sub, orgId: ctx.organizationId ?? ctx.orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
  };

  const visible: VisibleModelRow[] = [];
  for (const row of rows.results) {
    const rp = rpById.get(row.id);
    if (!rp) {
      // Legacy owner-only fallback: never leak a model without a permission row.
      if (row.created_by !== ctx.sub) continue;
    } else if (!canView(view, rp)) {
      continue;
    }
    const effective: ResourcePermission = rp ?? {
      id: '',
      resourceType: 'semantic_model',
      resourceId: row.id,
      orgId,
      ownerUserId: row.created_by,
      scope: 'personal',
      sharedWithUsers: [],
      promotedBy: null,
      promotedAt: null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
    visible.push({
      row,
      rp: effective,
      canMutate: await canMutateModel(env, ctx, effective)
    });
  }
  return visible;
}

async function listModels(env: Env, ctx: Identity, _url: URL): Promise<Response> {
  const visible = await listVisibleModelRows(env, ctx);
  return json({
    success: true,
    data: visible.map(({ row, rp, canMutate }) => toClient(row, { rp }, canMutate))
  });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

interface CreateModelBody {
  name?: string;
  baseTable?: string;
  dataConnectionId?: string;
  primaryKey?: string;
  timeColumn?: string;
  dimensions?: unknown;
  scope?: string;
  source?: string;
}

async function createModel(env: Env, ctx: Identity, request: Request): Promise<Response> {
  let body: CreateModelBody;
  try {
    body = (await request.json()) as CreateModelBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const name = body.name?.trim();
  const baseTable = body.baseTable?.trim();
  if (!name) return failure('name is required.', 400);
  if (!baseTable) return failure('base_table is required.', 400);
  if (!body.dataConnectionId?.trim()) return failure('data_connection_id is required.', 400);

  const baseError = validateBaseTable(baseTable);
  if (baseError) return failure(baseError, 400);

  const dimensionsError = validateDimensions(body.dimensions);
  if (dimensionsError) return failure(dimensionsError, 400);

  const orgId = ctx.organizationId ?? ctx.orgId;
  // Models are org-scoped rows with personal default scope; the scope gates
  // below control visibility, mirroring dashboards and saved queries.

  // Resolve + authorize the base data source. The connection must belong to the
  // same org, and the actor must be able to see it (a model's visibility is
  // anchored to the data source it wraps — you cannot model a source you
  // cannot see).
  const dataConnectionId = body.dataConnectionId.trim();
  const ds = await loadDataSource(env, dataConnectionId, ctx);
  if (!ds) return failure('data_connection_id does not exist.', 404);
  if (ds.orgId !== orgId) {
    return failure('data_connection_id does not belong to this organization.', 400);
  }
  if (dataConnectionId === WORKSPACE_DATASETS_CONNECTION_ID) {
    const catalog = await loadWorkspaceDatasetCatalog(env, ctx);
    if (![...catalog.versions.values()].some((entry) => entry.table === baseTable)) {
      return failure('base_table must name a ready, visible workspace dataset version.', 400);
    }
  } else if (ds.rp) {
    const canSee = canView(
      {
        identity: { sub: ctx.sub, orgId: ctx.organizationId ?? ctx.orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
      },
      ds.rp
    );
    if (!canSee) {
      return failure('You do not have access to the referenced data connection.', 403);
    }
  }

  // Default scope is personal regardless of project context -- Batch 5
  // retired `project` scope entirely (docs §3.1/§7); a project is now just
  // an organizational folder, not a visibility tier, so filing a model into
  // a project folder no longer implies sharing it with anyone. An explicit
  // scope above that requires the appropriate role.
  const explicitScope = body.scope;
  let scope: Scope = 'personal';
  if (explicitScope === 'personal' || explicitScope === 'org') {
    scope = explicitScope;
  } else if (explicitScope !== undefined) {
    return failure('scope must be one of personal, org.', 400);
  }

  if (scope === 'org') {
    const allowed = await userCanCreateOrgLevelResource(env, ctx);
    if (!allowed) {
      return failure('Only an Org Admin can create org-wide models. Create the model at personal scope instead and request org-wide sharing.', 403);
    }
  }

  // The model's scope must not exceed the data source's scope.
  const tooHigh = await scopeTooHighError(env, dataConnectionId, scope);
  if (tooHigh) return failure(tooHigh, 400);

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const primaryKey = body.primaryKey?.trim() || null;
  const timeColumn = body.timeColumn?.trim() || null;
  const dimensionsJson = JSON.stringify(body.dimensions ?? []);
  const source = normalizeSource(body.source);

  try {
    await env.DB.prepare(
      `INSERT INTO semantic_models
        (id, org_id, data_connection_id, name, base_table, primary_key, time_column, dimensions_json, source, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        orgId,
        body.dataConnectionId.trim(),
        name,
        baseTable,
        primaryKey,
        timeColumn,
        dimensionsJson,
        source,
        ctx.sub,
        now,
        now
      )
      .run();
  } catch (error) {
    // The database-level unique index (semantic_models_name_uniq) enforces
    // name-uniqueness-per-project. Surface that as a clear 409.
    if (error instanceof Error && /unique/i.test(error.message)) {
      return failure('A model with this name already exists in this workspace.', 409);
    }
    throw error;
  }

  await upsertResourcePermission(env, {
    resourceType: 'semantic_model',
    resourceId: id,
    orgId,
    ownerUserId: ctx.sub,
    scope,
    promotedBy: scope === 'org' ? ctx.sub : null,
    promotedAt: scope === 'org' ? now : null
  });

  const row = await env.DB.prepare(`${MODEL_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`)
    .bind(id, orgId)
    .first<SemanticModelRow>();
  if (!row) return failure('Failed to persist model.', 500);

  return json(
    {
      success: true,
      data: toClient(row, {
        rp: {
          id: '',
          resourceType: 'semantic_model',
          resourceId: id,
          orgId,
          ownerUserId: ctx.sub,
          scope,
          sharedWithUsers: [],
          promotedBy: scope === 'org' ? ctx.sub : null,
          promotedAt: scope === 'org' ? now : null,
          createdAt: now,
          updatedAt: now
        }
      }, true)
    },
    201
  );
}

// ---------------------------------------------------------------------------
// Load + visibility
// ---------------------------------------------------------------------------

/**
 * Load a model row + its resource_permissions, verifying the actor can view it
 * (canView). Returns a 404 Response when missing or not visible, otherwise the
 * row + permission bundle.
 */
export async function loadVisibleModel(
  env: Env,
  ctx: Identity,
  id: string
): Promise<{ row: SemanticModelRow; rp: ResourcePermission } | Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await env.DB.prepare(`${MODEL_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`)
    .bind(id, orgId)
    .first<SemanticModelRow>();
  if (!row) return failure('Model not found.', 404);

  const rp = await getResourcePermission(env, 'semantic_model', id);
  const effectiveRp: ResourcePermission | null =
    rp ??
    ({
      id: '',
      resourceType: 'semantic_model',
      resourceId: id,
      orgId,
      ownerUserId: row.created_by,
      scope: 'personal',
      sharedWithUsers: [],
      promotedBy: null,
      promotedAt: null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    } satisfies ResourcePermission);

  const canSee = canView(
    {
      identity: { sub: ctx.sub, orgId: ctx.organizationId ?? ctx.orgId, organizationRole: ctx.organizationRole, platformRole: ctx.platformRole }
    },
    effectiveRp
  );
  if (!canSee) return failure('Model not found.', 404);

  return { row, rp: effectiveRp };
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

interface UpdateModelBody {
  name?: string;
  baseTable?: string;
  primaryKey?: string;
  timeColumn?: string;
  dimensions?: unknown;
}

async function updateModel(
  env: Env,
  ctx: Identity,
  id: string,
  row: SemanticModelRow,
  rp: ResourcePermission,
  request: Request
): Promise<Response> {
  let body: UpdateModelBody;
  try {
    body = (await request.json()) as UpdateModelBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }

  const orgId = ctx.organizationId ?? ctx.orgId;
  const updatedAt = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const params: (string | number | null)[] = [updatedAt];

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!name) return failure('name cannot be empty.', 400);
    sets.push('name = ?');
    params.push(name);
  }

  if (body.baseTable !== undefined) {
    const baseTable = body.baseTable.trim();
    const baseError = validateBaseTable(baseTable);
    if (baseError) return failure(baseError, 400);
    if (row.data_connection_id === WORKSPACE_DATASETS_CONNECTION_ID) {
      const catalog = await loadWorkspaceDatasetCatalog(env, ctx);
      if (![...catalog.versions.values()].some((entry) => entry.table === baseTable)) {
        return failure('base_table must name a ready, visible workspace dataset version.', 400);
      }
    }
    sets.push('base_table = ?');
    params.push(baseTable);
  }

  if (body.primaryKey !== undefined) {
    sets.push('primary_key = ?');
    params.push(body.primaryKey.trim() || null);
  }

  if (body.timeColumn !== undefined) {
    sets.push('time_column = ?');
    params.push(body.timeColumn.trim() || null);
  }

  if (body.dimensions !== undefined) {
    const dimensionsError = validateDimensions(body.dimensions);
    if (dimensionsError) return failure(dimensionsError, 400);
    // A relationship's join keys are dimension names. Removing or renaming a
    // referenced dimension would leave the edge dangling; refuse with the
    // blocking edge names instead of silently deleting relationships.
    const dims = body.dimensions as Array<{ name: string }>;
    const newNames = new Set(dims.map((d) => d.name));
    const incident = await env.DB.prepare(
      `SELECT id, name, source_model_id AS sourceModelId, source_columns_json AS sourceColumnsJson,
              target_columns_json AS targetColumnsJson
         FROM semantic_model_relationships
        WHERE org_id = ? AND (source_model_id = ? OR target_model_id = ?)`
    )
      .bind(orgId, id, id)
      .all<{
        id: string;
        name: string;
        sourceModelId: string;
        sourceColumnsJson: string;
        targetColumnsJson: string;
      }>();
    for (const rel of incident.results) {
      const raw = rel.sourceModelId === id ? rel.sourceColumnsJson : rel.targetColumnsJson;
      let used: string[] = [];
      try {
        const parsed = JSON.parse(raw);
        used = Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
      } catch {
        used = [];
      }
      const missing = used.filter((column) => !newNames.has(column));
      if (missing.length > 0) {
        return failure(
          `Cannot remove or rename column(s) ${missing.join(', ')}: used by relationship "${rel.name}". Delete the relationship first.`,
          409
        );
      }
    }
    sets.push('dimensions_json = ?');
    params.push(JSON.stringify(body.dimensions));
  }

  // `data_connection_id` is intentionally immutable: it is the semantic anchor
  // that determines the model's scope ceiling. Re-associating would require
  // re-deriving and re-validating scope, which Batch 1 keeps out of PATCH.

  params.push(id, orgId);
  try {
    await env.DB.prepare(`UPDATE semantic_models SET ${sets.join(', ')} WHERE id = ? AND org_id = ?`)
      .bind(...params)
      .run();
  } catch (error) {
    if (error instanceof Error && /unique/i.test(error.message)) {
      return failure('A model with this name already exists in this workspace.', 409);
    }
    throw error;
  }

  const updatedRow = await env.DB.prepare(`${MODEL_SELECT} WHERE id = ? AND org_id = ? LIMIT 1`)
    .bind(id, orgId)
    .first<SemanticModelRow>();
  if (!updatedRow) return failure('Model not found.', 404);

  return json({ success: true, data: toClient(updatedRow, { rp }, true) });
}

// ---------------------------------------------------------------------------
// Delete (with extensible dependency check)
// ---------------------------------------------------------------------------

async function deleteModel(env: Env, ctx: Identity, id: string): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;

  // Extensibility point: refuse deletion while any dependent resource (e.g.
  // Batch 2 metrics) still references this model. The checkers are registered
  // by later batches; in Batch 1 there are none, so deletion proceeds.
  const dependents = await getSemanticModelDependents(env, id);
  if (dependents.total > 0) {
    const detail = dependents.byType.map((d) => `${d.count} ${d.resourceType}`).join(', ');
    return failure(
      `Cannot delete this model: it is referenced by ${detail}. Remove those references first.`,
      409
    );
  }

  // Relationships are structural edges: removing the model removes its edges
  // (metrics still block deletion above). Bump the other endpoint's updated_at
  // so list/detail caches reflect the change.
  const now = new Date().toISOString();
  const peers = await env.DB.prepare(
    `SELECT DISTINCT CASE WHEN source_model_id = ? THEN target_model_id ELSE source_model_id END AS otherId
       FROM semantic_model_relationships
      WHERE org_id = ? AND (source_model_id = ? OR target_model_id = ?)`
  )
    .bind(id, orgId, id, id)
    .all<{ otherId: string }>();
  await env.DB.prepare(
    'DELETE FROM semantic_model_relationships WHERE org_id = ? AND (source_model_id = ? OR target_model_id = ?)'
  )
    .bind(orgId, id, id)
    .run();
  for (const peer of peers.results) {
    await env.DB.prepare('UPDATE semantic_models SET updated_at = ? WHERE id = ? AND org_id = ?')
      .bind(now, peer.otherId, orgId)
      .run();
  }

  // No cascade in D1 — delete the model row, then its permission row, in two
  // sequential statements (mirrors saved_queries delete).
  await env.DB.prepare('DELETE FROM semantic_models WHERE id = ? AND org_id = ?').bind(id, orgId).run();
  await env.DB.prepare(
    "DELETE FROM resource_permissions WHERE resource_type = 'semantic_model' AND resource_id = ?"
  )
    .bind(id)
    .run();

  return json({ success: true });
}
