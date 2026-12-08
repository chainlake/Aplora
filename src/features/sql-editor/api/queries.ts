import { queryOptions } from '@tanstack/react-query';

import {
  getExplorerConnections,
  getExplorerDatabaseDetails,
  getExplorerDatabases,
  getExplorerSchemas,
  getExplorerTables,
  getExplorerTableDetails,
  getExplorerTableSample,
  getQueryHistory
} from './service';

export const dataExplorerKeys = {
  all: ['data-explorer'] as const,
  databases: (workspaceId: string, connectionId: string | null) =>
    [...dataExplorerKeys.all, 'databases', workspaceId, connectionId] as const,
  connections: (workspaceId: string) =>
    [...dataExplorerKeys.all, 'connections', workspaceId] as const,
  schemas: (workspaceId: string, database: string, connectionId: string | null) =>
    [...dataExplorerKeys.all, 'schemas', workspaceId, database, connectionId] as const,
  tables: (
    workspaceId: string,
    database: string,
    schema: string | null,
    connectionId: string | null
  ) => [...dataExplorerKeys.all, 'tables', workspaceId, database, schema, connectionId] as const,
  database: (workspaceId: string, database: string, connectionId: string | null) =>
    [...dataExplorerKeys.all, 'database', workspaceId, database, connectionId] as const,
  table: (
    workspaceId: string,
    database: string,
    table: string,
    schema: string | null,
    connectionId: string | null
  ) =>
    [...dataExplorerKeys.all, 'table', workspaceId, database, table, schema, connectionId] as const,
  sample: (
    workspaceId: string,
    database: string,
    table: string,
    schema: string | null,
    limit = 100,
    connectionId: string | null
  ) =>
    [
      ...dataExplorerKeys.all,
      'sample',
      workspaceId,
      database,
      table,
      schema,
      limit,
      connectionId
    ] as const,
  savedQueries: (workspaceId: string) =>
    [...dataExplorerKeys.all, 'saved-queries', workspaceId] as const,
  queryHistory: (workspaceId: string) =>
    [...dataExplorerKeys.all, 'query-history', workspaceId] as const
};

export function explorerConnectionsQueryOptions(workspaceId: string) {
  return queryOptions({
    queryKey: dataExplorerKeys.connections(workspaceId),
    queryFn: () => getExplorerConnections(),
    staleTime: 60_000
  });
}

/**
 * Fetch the database tree for one connection. `connectionId === null`
 * means "the default connection" (pre-multi-connection behavior --
 * `getDefaultConnection` on the gateway picks the latest row), which is
 * how callers that haven't migrated to the active-connection flow still
 * work. Multi-connection callers always pass an explicit id.
 */
export function explorerDatabasesQueryOptions(workspaceId: string, connectionId: string | null) {
  return queryOptions({
    queryKey: dataExplorerKeys.databases(workspaceId, connectionId),
    queryFn: () => getExplorerDatabases(connectionId),
    staleTime: 60_000
  });
}

export function explorerSchemasQueryOptions(
  workspaceId: string,
  database: string,
  connectionId: string | null
) {
  return queryOptions({
    queryKey: dataExplorerKeys.schemas(workspaceId, database, connectionId),
    queryFn: () => getExplorerSchemas(database, connectionId),
    staleTime: 60_000,
    enabled: Boolean(workspaceId && database)
  });
}

export function explorerTablesQueryOptions(
  workspaceId: string,
  database: string,
  schema: string | undefined,
  connectionId: string | null
) {
  const schemaKey = schema || null;
  return queryOptions({
    queryKey: dataExplorerKeys.tables(workspaceId, database, schemaKey, connectionId),
    queryFn: () => getExplorerTables(database, schema, connectionId),
    staleTime: 60_000,
    enabled: Boolean(workspaceId && database)
  });
}

export function explorerTableDetailsQueryOptions(
  workspaceId: string,
  database: string,
  table: string,
  schema: string | undefined,
  connectionId: string | null
) {
  return queryOptions({
    queryKey: dataExplorerKeys.table(workspaceId, database, table, schema || null, connectionId),
    queryFn: () => getExplorerTableDetails(database, table, schema, connectionId),
    staleTime: 60_000,
    enabled: Boolean(workspaceId && database && table)
  });
}

export function explorerDatabaseDetailsQueryOptions(
  workspaceId: string,
  database: string,
  connectionId: string | null
) {
  return queryOptions({
    queryKey: dataExplorerKeys.database(workspaceId, database, connectionId),
    queryFn: () => getExplorerDatabaseDetails(database, connectionId),
    staleTime: 60_000,
    enabled: Boolean(workspaceId && database)
  });
}

export function explorerTableSampleQueryOptions(
  workspaceId: string,
  database: string,
  table: string,
  limit: number,
  schema: string | undefined,
  connectionId: string | null
) {
  return queryOptions({
    queryKey: dataExplorerKeys.sample(
      workspaceId,
      database,
      table,
      schema || null,
      limit,
      connectionId
    ),
    queryFn: () => getExplorerTableSample(database, table, limit, schema, connectionId),
    staleTime: 30_000,
    enabled: Boolean(workspaceId && database && table)
  });
}

export function explorerQueryHistoryQueryOptions(workspaceId: string) {
  return queryOptions({
    queryKey: dataExplorerKeys.queryHistory(workspaceId),
    queryFn: () => getQueryHistory(),
    staleTime: 15_000,
    enabled: Boolean(workspaceId)
  });
}
