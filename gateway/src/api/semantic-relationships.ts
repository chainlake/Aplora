// Semantic model relationships (Model view Phase 1).
//
// A relationship is a *derived* resource: it has no resource_permissions row.
// Visibility = both endpoint models are visible; mutation = both endpoints are
// mutable. The table stores dimension names (the logical names in
// semantic_models.dimensions_json), never raw SQL, so every join key is
// validated against the model whitelist before it can reach SLayer.
//
// Routes:
//   GET    /api/relationships?modelId=&includeInactive=true
//   POST   /api/relationships
//   GET    /api/relationships/:id
//   PATCH  /api/relationships/:id
//   DELETE /api/relationships/:id

import { failure, json } from '../lib/http';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import { sanitizeSlayerSegment } from '../agents/slayer-convert';
import {
  canMutateModel,
  listVisibleModelRows,
  loadVisibleModel,
  parseDimensionsJson,
  type SemanticModelRow
} from './semantic-models';
import type { Env, Identity } from '../types';
import type { ResourcePermission } from '../permissions/types';

export type RelationshipCardinality =
  | 'one_to_one'
  | 'one_to_many'
  | 'many_to_one'
  | 'many_to_many';

export type CrossFilterDirection = 'single' | 'both';
export type RelationshipJoinType = 'left' | 'inner';
export type RelationshipSource = 'ai_agent' | 'manual';

export interface ModelRelationshipResponse {
  id: string;
  orgId: string;
  sourceModelId: string;
  sourceModelName: string;
  targetModelId: string;
  targetModelName: string;
  sourceColumns: string[];
  targetColumns: string[];
  cardinality: RelationshipCardinality;
  crossFilterDirection: CrossFilterDirection;
  isActive: boolean;
  joinType: RelationshipJoinType;
  name: string;
  description: string | null;
  source: RelationshipSource;
  canMutate: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface RelationshipRow {
  id: string;
  org_id: string;
  source_model_id: string;
  target_model_id: string;
  source_columns_json: string;
  target_columns_json: string;
  cardinality: RelationshipCardinality;
  cross_filter_direction: CrossFilterDirection;
  join_type: RelationshipJoinType;
  is_active: number;
  name: string;
  description: string | null;
  source: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  source_model_name: string;
  target_model_name: string;
  source_connection_id: string;
  target_connection_id: string;
}

const RELATIONSHIP_SELECT = `SELECT r.id, r.org_id,
       r.source_model_id, r.target_model_id,
       r.source_columns_json, r.target_columns_json,
       r.cardinality, r.cross_filter_direction, r.join_type, r.is_active,
       r.name, r.description, r.source, r.created_by, r.created_at, r.updated_at,
       s.name AS source_model_name, t.name AS target_model_name,
       s.data_connection_id AS source_connection_id,
       t.data_connection_id AS target_connection_id
  FROM semantic_model_relationships r
  JOIN semantic_models s ON s.id = r.source_model_id AND s.org_id = r.org_id
  JOIN semantic_models t ON t.id = r.target_model_id AND t.org_id = r.org_id`;

const CARDINALITIES: ReadonlySet<string> = new Set([
  'one_to_one',
  'one_to_many',
  'many_to_one',
  'many_to_many'
]);

const CROSS_FILTER_DIRECTIONS: ReadonlySet<string> = new Set(['single', 'both']);
const JOIN_TYPES: ReadonlySet<string> = new Set(['left', 'inner']);
const RELATIONSHIP_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normalizeSource(value: unknown): RelationshipSource {
  return value === 'manual' ? 'manual' : 'ai_agent';
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function toClient(row: RelationshipRow, canMutate: boolean): ModelRelationshipResponse {
  return {
    id: row.id,
    orgId: row.org_id,
    sourceModelId: row.source_model_id,
    sourceModelName: row.source_model_name,
    targetModelId: row.target_model_id,
    targetModelName: row.target_model_name,
    sourceColumns: parseStringArray(row.source_columns_json),
    targetColumns: parseStringArray(row.target_columns_json),
    cardinality: row.cardinality,
    crossFilterDirection: row.cross_filter_direction,
    isActive: row.is_active === 1,
    joinType: row.join_type,
    name: row.name,
    description: row.description,
    source: normalizeSource(row.source),
    canMutate,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function loadRelationshipRow(
  env: Env,
  orgId: string,
  id: string
): Promise<RelationshipRow | null> {
  return env.DB.prepare(`${RELATIONSHIP_SELECT} WHERE r.id = ? AND r.org_id = ? LIMIT 1`)
    .bind(id, orgId)
    .first<RelationshipRow>();
}

interface VisibleRelationship {
  row: RelationshipRow;
  source: { row: SemanticModelRow; rp: ResourcePermission };
  target: { row: SemanticModelRow; rp: ResourcePermission };
  canMutate: boolean;
}

async function loadVisibleRelationship(
  env: Env,
  ctx: Identity,
  id: string
): Promise<VisibleRelationship | Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = await loadRelationshipRow(env, orgId, id);
  if (!row) return failure('Relationship not found.', 404);

  const source = await loadVisibleModel(env, ctx, row.source_model_id);
  if (source instanceof Response) return failure('Relationship not found.', 404);
  const target = await loadVisibleModel(env, ctx, row.target_model_id);
  if (target instanceof Response) return failure('Relationship not found.', 404);

  const canMutate =
    (await canMutateModel(env, ctx, source.rp)) &&
    (await canMutateModel(env, ctx, target.rp));
  return { row, source, target, canMutate };
}

function assertSameConnection(source: SemanticModelRow, target: SemanticModelRow): string | null {
  if (source.data_connection_id !== target.data_connection_id) {
    return 'Both models must use the same data source; SLayer joins never cross datasources.';
  }
  return null;
}

function resolveDimensionName(
  model: SemanticModelRow,
  raw: string
): { name: string } | { error: string } {
  const dimensions = parseDimensionsJson(model.dimensions_json);
  const byName = dimensions.find((dimension) => dimension.name === raw);
  if (byName) return { name: byName.name };

  const byColumn = dimensions.filter((dimension) => dimension.column === raw);
  if (byColumn.length === 1) return { name: byColumn[0].name };
  if (byColumn.length > 1) {
    return {
      error: `Column "${raw}" is ambiguous on model "${model.name}". Use one of: ${byColumn
        .map((dimension) => dimension.name)
        .join(', ')}.`
    };
  }
  return {
    error: `Column "${raw}" is not declared on model "${model.name}". Available: ${
      dimensions.map((dimension) => dimension.name).join(', ') || 'none'
    }.`
  };
}

function resolveColumns(
  model: SemanticModelRow,
  raw: unknown
): { names: string[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: `Columns for model "${model.name}" must be a non-empty array.` };
  }
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      return { error: `Columns for model "${model.name}" must be non-empty strings.` };
    }
    const resolved = resolveDimensionName(model, item.trim());
    if ('error' in resolved) return resolved;
    names.push(resolved.name);
  }
  return { names };
}

function inferCardinality(
  source: SemanticModelRow,
  target: SemanticModelRow,
  sourceColumns: string[],
  targetColumns: string[]
): RelationshipCardinality {
  const sourcePk =
    sourceColumns.length === 1 &&
    typeof source.primary_key === 'string' &&
    sourceColumns[0] === source.primary_key;
  const targetPk =
    targetColumns.length === 1 &&
    typeof target.primary_key === 'string' &&
    targetColumns[0] === target.primary_key;
  if (sourcePk && targetPk) return 'one_to_one';
  if (targetPk) return 'many_to_one';
  if (sourcePk) return 'one_to_many';
  return 'many_to_one';
}

function pairKey(sourceColumns: string[], targetColumns: string[]): string {
  return sourceColumns
    .map((column, index) => `${column}\u0000${targetColumns[index] ?? ''}`)
    .sort()
    .join('\u0001');
}

async function assertNoDuplicatePairs(
  env: Env,
  orgId: string,
  sourceModelId: string,
  targetModelId: string,
  sourceColumns: string[],
  targetColumns: string[],
  excludeId?: string
): Promise<string | null> {
  const rows = await env.DB.prepare(
    `SELECT id, name, source_model_id, source_columns_json, target_columns_json
       FROM semantic_model_relationships
      WHERE org_id = ?
        AND ((source_model_id = ? AND target_model_id = ?)
          OR (source_model_id = ? AND target_model_id = ?))`
  )
    .bind(orgId, sourceModelId, targetModelId, targetModelId, sourceModelId)
    .all<{
      id: string;
      name: string;
      source_model_id: string;
      source_columns_json: string;
      target_columns_json: string;
    }>();
  const wanted = pairKey(sourceColumns, targetColumns);
  for (const row of rows.results) {
    if (excludeId && row.id === excludeId) continue;
    const forward = row.source_model_id === sourceModelId;
    const existing = forward
      ? pairKey(
          parseStringArray(row.source_columns_json),
          parseStringArray(row.target_columns_json)
        )
      : pairKey(
          parseStringArray(row.target_columns_json),
          parseStringArray(row.source_columns_json)
        );
    if (existing === wanted) {
      return `A relationship between these columns already exists ("${row.name}").`;
    }
  }
  return null;
}

async function assertNoActiveConflict(
  env: Env,
  orgId: string,
  sourceModelId: string,
  targetModelId: string,
  excludeId?: string
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT id, name FROM semantic_model_relationships
      WHERE org_id = ? AND is_active = 1
        AND ((source_model_id = ? AND target_model_id = ?)
          OR (source_model_id = ? AND target_model_id = ?))
        ${excludeId ? 'AND id != ?' : ''}
      LIMIT 1`
  )
    .bind(
      orgId,
      sourceModelId,
      targetModelId,
      targetModelId,
      sourceModelId,
      ...(excludeId ? [excludeId] : [])
    )
    .first<{ id: string; name: string }>();
  if (!row) return null;
  return `Another active relationship already exists between these models ("${row.name}"). Deactivate it first.`;
}

async function resolveRelationshipName(
  env: Env,
  orgId: string,
  source: SemanticModelRow,
  target: SemanticModelRow,
  rawName: unknown,
  excludeId?: string
): Promise<{ name: string } | { error: string; status: number }> {
  const provided = typeof rawName === 'string' ? rawName.trim() : '';
  let base = provided;
  if (base) {
    if (!RELATIONSHIP_NAME_RE.test(base) || base.startsWith('__slayer_')) {
      return {
        error:
          'Relationship name must start with a letter or underscore and contain only letters, digits, and underscores.',
        status: 400
      };
    }
  } else {
    base = sanitizeSlayerSegment(`${source.name}_${target.name}`);
    if (!RELATIONSHIP_NAME_RE.test(base)) base = `rel_${base}`;
  }

  const modelRows = await env.DB.prepare(
    `SELECT name FROM semantic_models WHERE org_id = ? AND data_connection_id = ?`
  )
    .bind(orgId, source.data_connection_id)
    .all<{ name: string }>();
  const modelNames = new Set(modelRows.results.map((row) => row.name.toLowerCase()));
  if (modelNames.has(base.toLowerCase())) {
    return {
      error: `Relationship name "${base}" collides with a model name in this data source. Choose another name.`,
      status: 409
    };
  }

  const existingRows = await env.DB.prepare(
    `SELECT id, name FROM semantic_model_relationships
      WHERE org_id = ? AND source_model_id = ?`
  )
    .bind(orgId, source.id)
    .all<{ id: string; name: string }>();
  const used = new Set(
    existingRows.results
      .filter((row) => !excludeId || row.id !== excludeId)
      .map((row) => row.name.toLowerCase())
  );

  if (!provided) {
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    return { name: candidate };
  }
  if (used.has(base.toLowerCase())) {
    return {
      error: `A relationship named "${base}" already exists on this model.`,
      status: 409
    };
  }
  return { name: base };
}

async function touchModels(env: Env, orgId: string, modelIds: string[]): Promise<void> {
  const now = new Date().toISOString();
  for (const modelId of new Set(modelIds)) {
    await env.DB.prepare('UPDATE semantic_models SET updated_at = ? WHERE id = ? AND org_id = ?')
      .bind(now, modelId, orgId)
      .run();
  }
}

interface RelationshipBody {
  sourceModelId?: unknown;
  targetModelId?: unknown;
  sourceColumns?: unknown;
  targetColumns?: unknown;
  cardinality?: unknown;
  crossFilterDirection?: unknown;
  isActive?: unknown;
  joinType?: unknown;
  name?: unknown;
  description?: unknown;
  source?: unknown;
}

async function parseBody(request: Request): Promise<RelationshipBody | Response> {
  try {
    return (await request.json()) as RelationshipBody;
  } catch {
    return failure('Request body must be valid JSON.', 400);
  }
}

async function listRelationships(env: Env, ctx: Identity, url: URL): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const modelId = url.searchParams.get('modelId');
  const includeInactive = url.searchParams.get('includeInactive') !== 'false';

  const visibleModels = await listVisibleModelRows(env, ctx);
  const visibleById = new Map(visibleModels.map((entry) => [entry.row.id, entry]));
  if (modelId && !visibleById.has(modelId)) {
    return failure('Model not found.', 404);
  }

  let sql = `${RELATIONSHIP_SELECT} WHERE r.org_id = ?`;
  const params: string[] = [orgId];
  if (modelId) {
    sql += ' AND (r.source_model_id = ? OR r.target_model_id = ?)';
    params.push(modelId, modelId);
  }
  if (!includeInactive) sql += ' AND r.is_active = 1';
  sql += ' ORDER BY r.updated_at DESC';

  const rows = await env.DB.prepare(sql).bind(...params).all<RelationshipRow>();
  const data = rows.results
    .filter(
      (row) =>
        visibleById.has(row.source_model_id) && visibleById.has(row.target_model_id)
    )
    .map((row) => {
      const source = visibleById.get(row.source_model_id)!;
      const target = visibleById.get(row.target_model_id)!;
      return toClient(row, source.canMutate && target.canMutate);
    });
  return json({ success: true, data });
}

async function createRelationship(env: Env, ctx: Identity, request: Request): Promise<Response> {
  const body = await parseBody(request);
  if (body instanceof Response) return body;

  const sourceModelId =
    typeof body.sourceModelId === 'string' ? body.sourceModelId.trim() : '';
  const targetModelId =
    typeof body.targetModelId === 'string' ? body.targetModelId.trim() : '';
  if (!sourceModelId) return failure('sourceModelId is required.', 400);
  if (!targetModelId) return failure('targetModelId is required.', 400);
  if (sourceModelId === targetModelId) {
    return failure('Self-relationships are not supported.', 400);
  }

  const source = await loadVisibleModel(env, ctx, sourceModelId);
  if (source instanceof Response) return source;
  const target = await loadVisibleModel(env, ctx, targetModelId);
  if (target instanceof Response) return target;

  if (!(await canMutateModel(env, ctx, source.rp)) || !(await canMutateModel(env, ctx, target.rp))) {
    return failure('You need edit access to both models to create a relationship.', 403);
  }
  const connectionError = assertSameConnection(source.row, target.row);
  if (connectionError) return failure(connectionError, 400);

  const sourceResolved = resolveColumns(source.row, body.sourceColumns);
  if ('error' in sourceResolved) return failure(sourceResolved.error, 400);
  const targetResolved = resolveColumns(target.row, body.targetColumns);
  if ('error' in targetResolved) return failure(targetResolved.error, 400);
  if (sourceResolved.names.length !== targetResolved.names.length) {
    return failure('sourceColumns and targetColumns must have the same length.', 400);
  }

  const cardinality =
    typeof body.cardinality === 'string' && body.cardinality
      ? body.cardinality
      : inferCardinality(
          source.row,
          target.row,
          sourceResolved.names,
          targetResolved.names
        );
  if (!CARDINALITIES.has(cardinality)) {
    return failure('cardinality must be one of one_to_one, one_to_many, many_to_one, many_to_many.', 400);
  }
  const crossFilterDirection =
    typeof body.crossFilterDirection === 'string' && body.crossFilterDirection
      ? body.crossFilterDirection
      : 'single';
  if (!CROSS_FILTER_DIRECTIONS.has(crossFilterDirection)) {
    return failure('crossFilterDirection must be one of single, both.', 400);
  }
  const joinType =
    typeof body.joinType === 'string' && body.joinType ? body.joinType : 'left';
  if (!JOIN_TYPES.has(joinType)) {
    return failure('joinType must be one of left, inner.', 400);
  }
  const isActive = typeof body.isActive === 'boolean' ? body.isActive : true;

  const orgId = ctx.organizationId ?? ctx.orgId;
  if (isActive) {
    const conflict = await assertNoActiveConflict(
      env,
      orgId,
      sourceModelId,
      targetModelId
    );
    if (conflict) return failure(conflict, 409);
  }
  const duplicate = await assertNoDuplicatePairs(
    env,
    orgId,
    sourceModelId,
    targetModelId,
    sourceResolved.names,
    targetResolved.names
  );
  if (duplicate) return failure(duplicate, 409);

  const nameResult = await resolveRelationshipName(
    env,
    orgId,
    source.row,
    target.row,
    body.name
  );
  if ('error' in nameResult) return failure(nameResult.error, nameResult.status);

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      `INSERT INTO semantic_model_relationships
        (id, org_id, source_model_id, target_model_id, source_columns_json, target_columns_json,
         cardinality, cross_filter_direction, join_type, is_active, name, description, source,
         created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        orgId,
        sourceModelId,
        targetModelId,
        JSON.stringify(sourceResolved.names),
        JSON.stringify(targetResolved.names),
        cardinality,
        crossFilterDirection,
        joinType,
        isActive ? 1 : 0,
        nameResult.name,
        typeof body.description === 'string' && body.description.trim()
          ? body.description.trim()
          : null,
        normalizeSource(body.source),
        ctx.sub,
        now,
        now
      )
      .run();
  } catch (error) {
    if (error instanceof Error && /unique/i.test(error.message)) {
      return failure('A relationship with this name already exists.', 409);
    }
    throw error;
  }

  await touchModels(env, orgId, [sourceModelId, targetModelId]);
  const row = await loadRelationshipRow(env, orgId, id);
  if (!row) return failure('Failed to persist relationship.', 500);
  return json({ success: true, data: toClient(row, true) }, 201);
}

async function updateRelationship(
  env: Env,
  ctx: Identity,
  loaded: VisibleRelationship,
  request: Request
): Promise<Response> {
  const body = await parseBody(request);
  if (body instanceof Response) return body;
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = loaded.row;

  const endpointFieldsPresent =
    body.sourceModelId !== undefined ||
    body.targetModelId !== undefined ||
    body.sourceColumns !== undefined ||
    body.targetColumns !== undefined;

  let source = loaded.source;
  let target = loaded.target;
  let sourceColumns = parseStringArray(row.source_columns_json);
  let targetColumns = parseStringArray(row.target_columns_json);

  if (endpointFieldsPresent) {
    if (
      body.sourceModelId === undefined ||
      body.targetModelId === undefined ||
      body.sourceColumns === undefined ||
      body.targetColumns === undefined
    ) {
      return failure(
        'sourceModelId, targetModelId, sourceColumns, and targetColumns must be updated together.',
        400
      );
    }
    const sourceModelId =
      typeof body.sourceModelId === 'string' ? body.sourceModelId.trim() : '';
    const targetModelId =
      typeof body.targetModelId === 'string' ? body.targetModelId.trim() : '';
    if (!sourceModelId || !targetModelId) {
      return failure('Both model ids are required.', 400);
    }
    if (sourceModelId === targetModelId) {
      return failure('Self-relationships are not supported.', 400);
    }
    const nextSource = await loadVisibleModel(env, ctx, sourceModelId);
    if (nextSource instanceof Response) return nextSource;
    const nextTarget = await loadVisibleModel(env, ctx, targetModelId);
    if (nextTarget instanceof Response) return nextTarget;
    if (
      !(await canMutateModel(env, ctx, nextSource.rp)) ||
      !(await canMutateModel(env, ctx, nextTarget.rp))
    ) {
      return failure('You need edit access to both models to update a relationship.', 403);
    }
    const connectionError = assertSameConnection(nextSource.row, nextTarget.row);
    if (connectionError) return failure(connectionError, 400);
    const sourceResolved = resolveColumns(nextSource.row, body.sourceColumns);
    if ('error' in sourceResolved) return failure(sourceResolved.error, 400);
    const targetResolved = resolveColumns(nextTarget.row, body.targetColumns);
    if ('error' in targetResolved) return failure(targetResolved.error, 400);
    if (sourceResolved.names.length !== targetResolved.names.length) {
      return failure('sourceColumns and targetColumns must have the same length.', 400);
    }
    source = nextSource;
    target = nextTarget;
    sourceColumns = sourceResolved.names;
    targetColumns = targetResolved.names;
  }

  const cardinality =
    body.cardinality === undefined ? row.cardinality : String(body.cardinality);
  if (!CARDINALITIES.has(cardinality)) {
    return failure('cardinality must be one of one_to_one, one_to_many, many_to_one, many_to_many.', 400);
  }
  const crossFilterDirection =
    body.crossFilterDirection === undefined
      ? row.cross_filter_direction
      : String(body.crossFilterDirection);
  if (!CROSS_FILTER_DIRECTIONS.has(crossFilterDirection)) {
    return failure('crossFilterDirection must be one of single, both.', 400);
  }
  const joinType = body.joinType === undefined ? row.join_type : String(body.joinType);
  if (!JOIN_TYPES.has(joinType)) {
    return failure('joinType must be one of left, inner.', 400);
  }
  const isActive = typeof body.isActive === 'boolean' ? body.isActive : row.is_active === 1;
  const description =
    body.description === undefined
      ? row.description
      : typeof body.description === 'string' && body.description.trim()
        ? body.description.trim()
        : null;

  if (isActive) {
    const conflict = await assertNoActiveConflict(
      env,
      orgId,
      source.row.id,
      target.row.id,
      row.id
    );
    if (conflict) return failure(conflict, 409);
  }
  const duplicate = await assertNoDuplicatePairs(
    env,
    orgId,
    source.row.id,
    target.row.id,
    sourceColumns,
    targetColumns,
    row.id
  );
  if (duplicate) return failure(duplicate, 409);

  let name = row.name;
  if (body.name !== undefined || endpointFieldsPresent) {
    const nameResult = await resolveRelationshipName(
      env,
      orgId,
      source.row,
      target.row,
      body.name === undefined ? row.name : body.name,
      row.id
    );
    if ('error' in nameResult) return failure(nameResult.error, nameResult.status);
    name = nameResult.name;
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE semantic_model_relationships
        SET source_model_id = ?, target_model_id = ?, source_columns_json = ?,
            target_columns_json = ?, cardinality = ?, cross_filter_direction = ?,
            join_type = ?, is_active = ?, name = ?, description = ?, updated_at = ?
      WHERE id = ? AND org_id = ?`
  )
    .bind(
      source.row.id,
      target.row.id,
      JSON.stringify(sourceColumns),
      JSON.stringify(targetColumns),
      cardinality,
      crossFilterDirection,
      joinType,
      isActive ? 1 : 0,
      name,
      description,
      now,
      row.id,
      orgId
    )
    .run();

  await touchModels(env, orgId, [row.source_model_id, row.target_model_id, source.row.id, target.row.id]);
  const updated = await loadRelationshipRow(env, orgId, row.id);
  if (!updated) return failure('Relationship not found.', 404);
  return json({ success: true, data: toClient(updated, loaded.canMutate) });
}

async function deleteRelationship(
  env: Env,
  ctx: Identity,
  loaded: VisibleRelationship
): Promise<Response> {
  const orgId = ctx.organizationId ?? ctx.orgId;
  const row = loaded.row;
  await env.DB.prepare('DELETE FROM semantic_model_relationships WHERE id = ? AND org_id = ?')
    .bind(row.id, orgId)
    .run();
  await touchModels(env, orgId, [row.source_model_id, row.target_model_id]);
  return json({ success: true });
}

export async function handleRelationships(
  env: Env,
  ctx: Identity,
  request: Request,
  url: URL
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  if (request.method === 'GET') return listRelationships(env, ctx, url);
  if (request.method === 'POST') return createRelationship(env, ctx, request);
  return failure('Method not allowed', 405);
}

export async function handleRelationship(
  env: Env,
  ctx: Identity,
  id: string,
  request: Request
): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  const loaded = await loadVisibleRelationship(env, ctx, id);
  if (loaded instanceof Response) return loaded;

  if (request.method === 'GET') {
    return json({ success: true, data: toClient(loaded.row, loaded.canMutate) });
  }
  if (request.method === 'PATCH') {
    if (!loaded.canMutate) {
      return failure('You need edit access to both models to update a relationship.', 403);
    }
    return updateRelationship(env, ctx, loaded, request);
  }
  if (request.method === 'DELETE') {
    if (!loaded.canMutate) {
      return failure('You need edit access to both models to delete a relationship.', 403);
    }
    return deleteRelationship(env, ctx, loaded);
  }
  return failure('Method not allowed', 405);
}
