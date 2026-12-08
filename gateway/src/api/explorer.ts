import {
  DATA_SOURCE_ACCESS_DENIED_MESSAGE,
  getConnectionById,
  getDefaultConnection,
  isDataSourceAccessDeniedError,
  isNoDataSourceConfiguredError,
  listVisibleDataConnections,
  queryConnectorMetadata,
  type Connection
} from '../connectors/connector';
import { failure, json } from '../lib/http';
import { boundedRows } from '../sql/policy';
import { requireMfaComplianceForActiveOrg } from '../auth/mfa-enforcement';
import type { Env, Identity } from '../types';
import { loadUploadsCatalog, runUploadsQuery } from './uploads-query';

/**
 * Slim connection metadata the explorer needs to render "this tree belongs
 * to <name> (<dbType> · <database>)" labels. Built from the same `Connection`
 * shape `getDefaultConnection` / `getConnectionById` return; `database` is
 * pulled from `conn.config.database` because that's what the connector binds
 * the DSN to (the cross-database check in `connector.ts` raises against
 * that value, not the connection's display name).
 */
function connectionSummary(conn: Connection, name?: string): {
  id: string;
  name: string;
  dbType: string;
  database?: string;
} {
  const cfg = conn.config ?? {};
  const database = typeof cfg.database === 'string' ? cfg.database : undefined;
  return {
    id: conn.id,
    name: name ?? '',
    dbType: conn.db_type,
    database
  };
}

/** Map a connector `table_preview` response to the explorer's sample shape. */
function toExplorerSample(preview: Record<string, unknown> | null): Record<string, unknown> {
  const columns = (preview?.columns as string[]) ?? [];
  const columnTypes = (preview?.column_types as string[]) ?? [];
  const rows = (preview?.rows as unknown[][]) ?? [];
  const stats = preview?.stats as Record<string, unknown> | undefined;
  return {
    meta: columns.map((name, index) => ({ name, type: columnTypes[index] ?? 'String' })),
    data: rows.map((row) => Object.fromEntries(columns.map((name, index) => [name, row[index] ?? null]))),
    rows: rows.length,
    ...(stats && Object.keys(stats).length > 0 ? { stats } : {})
  };
}

export async function handleExplorer(env: Env, ctx: Identity, request: Request, path: string, url: URL): Promise<Response> {
  const mfaBlock = await requireMfaComplianceForActiveOrg(env, ctx, request);
  if (mfaBlock) return mfaBlock;

  // Multi-connection support: when the caller passes `?connectionId=...`,
  // resolve that specific connection (with the same visibility filter as the
  // default-connection path) instead of falling back to `getDefaultConnection`.
  // Without a `connectionId`, behavior is unchanged from the previous
  // single-connection explorer so existing clients keep working.
  const requestedConnectionId = url.searchParams.get('connectionId');
  let conn: Connection;
  let connName: string | undefined;
  try {
    if (requestedConnectionId) {
      conn = await getConnectionById(env, ctx, requestedConnectionId);
      // Look up the connection's display name so the response can echo it
      // back to the console (which then renders "<name> (<dbType> · <db>)").
      // The lookup is free here -- the visibility query we just did inside
      // getConnectionById already enumerated every candidate row.
      const { visible } = await listVisibleDataConnections(env, ctx);
      connName = visible.find((c) => c.id === requestedConnectionId)?.name;
    } else {
      conn = await getDefaultConnection(env, ctx);
    }
  } catch (error) {
    // A visibility denial is an authorization outcome, not a server failure:
    // surface it as 403 with the specific reason instead of letting it
    // propagate to the global 502 catch-all.
    if (isDataSourceAccessDeniedError(error)) {
      return failure(error instanceof Error ? error.message : DATA_SOURCE_ACCESS_DENIED_MESSAGE, 403);
    }
    // No data source at all is a normal state for a fresh workspace, not a
    // server failure. Return a graceful empty result (flagged with
    // `noDataSource`) so the explorer sidebar can render its "add a data
    // source" empty state instead of surfacing a 502 error.
    if (isNoDataSourceConfiguredError(error)) {
      return json({ success: true, data: [], noDataSource: true });
    }
    throw error;
  }
  if (path === '/api/explorer/databases') {
    // Plan 011 (uploads as tables) + SQL Editor Files semantics: the
    // uploads connection exposes a single fixed pseudo-database `files`
    // (the `:database` segment is accepted but ignored everywhere below,
    // so legacy `uploads` deep links keep working).
    if (conn.db_type === 'uploads') {
      return json({
        success: true,
        data: {
          connection: connectionSummary(conn, connName ?? 'Files'),
          databases: [{ name: 'files', has_schemas: false }]
        }
      });
    }
    const tree = await queryConnectorMetadata(env, conn, '/connectors/metadata/tree');
    if (!tree) return failure('Unable to load the database tree from the connector.', 502);
    const nodes = (tree.databases as Array<{ name: string; has_schemas?: boolean }>) ?? [];
    // Echo the active connection so the console can label the tree ("this
    // is the <name> database tree"), and so the row of active indicators
    // in the sidebar can render against a stable id without a second round
    // trip.
    return json({
      success: true,
      data: {
        connection: connectionSummary(conn, connName),
        databases: nodes.map((node) => ({ name: node.name, has_schemas: node.has_schemas === true }))
      }
    });
  }
  if (path === '/api/explorer/dialect-basics') {
    return handleDialectBasics(env, conn, url);
  }
  // Lazy tree levels below a database: schemas (PostgreSQL) or tables.
  const schemasMatch = path.match(/^\/api\/explorer\/databases\/([^/]+)\/schemas$/);
  if (schemasMatch) {
    // Plan 011: uploads has no schemas — single flat level.
    if (conn.db_type === 'uploads') return json({ success: true, data: [] });
    const database = decodeURIComponent(schemasMatch[1]);
    const schemas = await queryConnectorMetadata(env, conn, '/connectors/metadata/schemas', { database });
    if (!schemas) return failure('Unable to load schemas from the connector.', 502);
    const list = (schemas.schemas as string[]) ?? [];
    return json({ success: true, data: list.map((name) => ({ name })) });
  }
  const dbTablesMatch = path.match(/^\/api\/explorer\/databases\/([^/]+)\/tables$/);
  if (dbTablesMatch) {
    // Plan 011: tables are the caller's slugged uploads (one per sheet).
    if (conn.db_type === 'uploads') {
      const catalog = await loadUploadsCatalog(env, ctx);
      return json({
        success: true,
        data: catalog.tables.map((t) => ({ name: t.table, type: 'table' }))
      });
    }
    const database = decodeURIComponent(dbTablesMatch[1]);
    const schema = url.searchParams.get('schema') ?? '';
    const tables = await queryConnectorMetadata(env, conn, '/connectors/metadata/tables', {
      database,
      schema
    });
    if (!tables) return failure('Unable to load tables from the connector.', 502);
    const list = (tables.tables as Array<{ name: string; type?: string }>) ?? [];
    return json({
      success: true,
      data: list.map((table) => ({ name: table.name, type: table.type === 'view' ? 'view' : 'table' }))
    });
  }
  const databaseMatch = path.match(/^\/api\/explorer\/database\/([^/]+)$/);
  if (databaseMatch) {
    const database = decodeURIComponent(databaseMatch[1]);
    if (conn.db_type === 'uploads') {
      return json({ success: true, data: { database: 'files', engine: 'uploads' } });
    }
    const details = await queryConnectorMetadata(env, conn, '/connectors/metadata/database_details', {
      database
    });
    if (!details) return failure('Unable to load database details from the connector.', 502);
    return json({
      success: true,
      data: { database, ...((details.details as Record<string, unknown>) ?? {}) }
    });
  }
  const match = path.match(/^\/api\/explorer\/table\/([^/]+)\/([^/]+)(\/sample)?$/);
  if (!match) return failure('Gateway endpoint not found.', 404);
  const database = decodeURIComponent(match[1]); const table = decodeURIComponent(match[2]);
  const schema = url.searchParams.get('schema') ?? '';
  // Plan 011: details + sample for upload tables, resolved from the
  // caller's catalog (no connector involved).
  if (conn.db_type === 'uploads') {
    const catalog = await loadUploadsCatalog(env, ctx);
    const entry = catalog.byName.get(table.toLowerCase());
    if (!entry) return failure(`Unknown upload table: ${table}.`, 404);
    if (match[3]) {
      const limit = boundedRows(url.searchParams.get('limit'), 10, 100);
      const sampled = await runUploadsQuery(env, ctx, `SELECT * FROM "${entry.table}" LIMIT ${limit}`, { maxRows: limit });
      if (!sampled.ok) return failure(sampled.message, sampled.status === 404 ? 404 : 502);
      return json({
        success: true,
        data: {
          meta: sampled.columns.map((name, index) => ({ name, type: sampled.columnTypes[index] ?? 'String' })),
          data: sampled.rows.map((row) => {
            const record: Record<string, unknown> = {};
            sampled.columns.forEach((name, index) => {
              record[name] = (row as unknown[])[index] ?? null;
            });
            return record;
          }),
          rows: sampled.rows.length
        }
      });
    }
    return json({
      success: true,
      data: {
        database: 'files',
        schema: undefined,
        table: entry.table,
        engine: 'uploads',
        comment: entry.fileName,
        total_rows: entry.rowCount,
        columns: entry.columns
      }
    });
  }
  if (match[3]) {
    const limit = String(boundedRows(url.searchParams.get('limit'), 10, 100));
    const preview = await queryConnectorMetadata(env, conn, '/connectors/metadata/table_preview', {
      database,
      schema,
      table,
      limit
    });
    if (!preview) return failure('Unable to load the table sample from the connector.', 502);
    return json({ success: true, data: toExplorerSample(preview) });
  }
  const details = await queryConnectorMetadata(env, conn, '/connectors/metadata/table_details', {
    database,
    schema,
    table
  });
  if (!details) return failure('Unable to load table details from the connector.', 502);
  return json({
    success: true,
    data: {
      database,
      schema: schema || undefined,
      name: table,
      ...((details.details as Record<string, unknown>) ?? {})
    }
  });
}

async function handleDialectBasics(env: Env, conn: Connection, url: URL): Promise<Response> {
  const dbType = url.searchParams.get('db_type') || '';
  const [functionsRes, schemasRes] = await Promise.all([
    queryConnectorMetadata(env, conn, '/connectors/metadata/functions'),
    queryConnectorMetadata(env, conn, '/connectors/metadata/schemas'),
  ]);
  return json({
    success: true,
    data: {
      db_type: dbType,
      functions: (functionsRes?.functions as Array<Record<string, unknown>>) || [],
      schemas: (schemasRes?.schemas as string[]) || [],
      supports_schemas: Array.isArray(schemasRes?.schemas) && (schemasRes?.schemas as string[]).length > 0,
    },
  });
}
