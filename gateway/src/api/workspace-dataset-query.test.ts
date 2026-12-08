import { describe, expect, test } from 'bun:test';
import { datasetVersionStorageKey } from '../lib/workspace-dataset-keys';
import {
  buildWorkspaceDatasetCatalog,
  generatedDatasetTableName,
  rewriteWorkspaceDatasetSql,
  type WorkspaceDatasetCatalogRow
} from './workspace-dataset-query';

const orgId = 'org-a';
const datasetId = '123e4567-e89b-42d3-a456-426614174000';
const versionId = '223e4567-e89b-42d3-a456-426614174000';
const table = 'ds_123e4567e89b42d3a456426614174000_v2';

function row(overrides: Partial<WorkspaceDatasetCatalogRow> = {}): WorkspaceDatasetCatalogRow {
  return {
    org_id: orgId,
    dataset_id: datasetId,
    dataset_name: 'Orders',
    current_version_id: versionId,
    dataset_status: 'ready',
    version_id: versionId,
    version_number: 2,
    storage_key: datasetVersionStorageKey(orgId, datasetId, versionId),
    schema_json: JSON.stringify({ fields: [{ name: 'order_id', type: 'BIGINT' }] }),
    row_count: 25,
    version_status: 'ready',
    ...overrides
  };
}

function catalog(overrides: Partial<WorkspaceDatasetCatalogRow> = {}) {
  return buildWorkspaceDatasetCatalog(orgId, [row(overrides)], 'workspace-bucket');
}

describe('workspace dataset SQL allowlist', () => {
  test('builds canonical pinned names and rejects wrong-org, bad-key, and non-ready rows', () => {
    const valid = catalog();
    expect(valid.versions.get(table)?.storageKey).toBe(datasetVersionStorageKey(orgId, datasetId, versionId));
    expect(generatedDatasetTableName(datasetId, 2)).toBe(table);
    expect(buildWorkspaceDatasetCatalog(orgId, [row({ org_id: 'org-b' })]).versions.size).toBe(0);
    expect(buildWorkspaceDatasetCatalog(orgId, [row({ storage_key: 'derived/other/data.parquet' })]).versions.size).toBe(0);
    expect(buildWorkspaceDatasetCatalog(orgId, [row({ version_status: 'purging' })]).versions.size).toBe(0);
    expect(buildWorkspaceDatasetCatalog(orgId, [row({ dataset_status: 'deleting' })]).versions.size).toBe(0);
  });

  test('rewrites bare and fixed-database names while preserving literals, comments, and bind placeholders', () => {
    const sql = `SELECT ?, order_id FROM datasets.${table} /* ${table} */ WHERE note = '${table}' -- ${table}\nLIMIT 5`;
    const rewritten = rewriteWorkspaceDatasetSql(sql, catalog());
    expect(rewritten).toContain(`FROM read_parquet('s3://workspace-bucket/${datasetVersionStorageKey(orgId, datasetId, versionId)}')`);
    expect(rewritten).toContain(`/* ${table} */`);
    expect(rewritten).toContain(`'${table}'`);
    expect(rewritten).toContain('?');
  });

  test('allows joins only when every referenced table is in the caller catalog', () => {
    const secondId = '323e4567-e89b-42d3-a456-426614174000';
    const secondVersion = '423e4567-e89b-42d3-a456-426614174000';
    const second = row({ dataset_id: secondId, version_id: secondVersion, version_number: 1,
      storage_key: datasetVersionStorageKey(orgId, secondId, secondVersion), dataset_name: 'Customers' });
    const joined = buildWorkspaceDatasetCatalog(orgId, [row(), second], 'workspace-bucket');
    const secondTable = 'ds_323e4567e89b42d3a456426614174000_v1';
    expect(rewriteWorkspaceDatasetSql(`SELECT * FROM ${table} a JOIN ${secondTable} b ON a.order_id = b.id`, joined))
      .toContain(`read_parquet('s3://workspace-bucket/${second.storage_key}')`);
    expect(() => rewriteWorkspaceDatasetSql(`SELECT * FROM ${table} a JOIN ${secondTable} b`, catalog())).toThrow(/Unknown or unavailable/);
  });

  test('supports CTE and derived-table names only when their underlying sources are authorized', () => {
    const cte = rewriteWorkspaceDatasetSql(`WITH recent AS (SELECT * FROM ${table}) SELECT * FROM recent`, catalog());
    expect(cte.match(/read_parquet\(/g)).toHaveLength(1);
    const derived = rewriteWorkspaceDatasetSql(`SELECT * FROM (SELECT * FROM ${table}) AS recent`, catalog());
    expect(derived.match(/read_parquet\(/g)).toHaveLength(1);
    expect(() => rewriteWorkspaceDatasetSql('WITH recent AS (SELECT * FROM private_table) SELECT * FROM recent', catalog()))
      .toThrow(/Unknown or unavailable/);
  });

  test.each([
    `SELECT * FROM ds_123e4567e89b42d3a456426614174000_v999`,
    `SELECT * FROM other.${table}`,
    `SELECT * FROM read_parquet('s3://attacker/private.parquet')`,
    `SELECT * FROM '${datasetVersionStorageKey(orgId, datasetId, versionId)}'`,
    `SELECT * FROM ${table} JOIN httpfs('https://attacker/file') x`,
    `SELECT * FROM ${table}; DROP TABLE x`
  ])('rejects unauthorized source syntax: %s', (sql) => {
    expect(() => rewriteWorkspaceDatasetSql(sql, catalog())).toThrow();
  });

  test.each([
    `SELECT http_get('https://outside.invalid') FROM ${table}`,
    `SELECT http_post('http://' || 'outside.invalid') FROM ${table}`,
    `SELECT http_get(?) FROM ${table}`,
    `SELECT glob(?) FROM ${table}`,
    `SELECT file_exists(?) FROM ${table}`,
    `SELECT scan_csv(?) FROM ${table}`,
    `SELECT read_csv_auto(?) FROM ${table}`,
    `SELECT sqlite_scan(?) FROM ${table}`,
    `SELECT pragma_table_info(?) FROM ${table}`,
    `SELECT load_extension(?) FROM ${table}`,
    `SELECT duckdb_secrets() FROM ${table}`,
    `SELECT getenv(?) FROM ${table}`,
    `SELECT query_table(?) FROM ${table}`,
    `SELECT nextval(?) FROM ${table}`,
    `SELECT setval(?, 1) FROM ${table}`,
    `SELECT checkpoint() FROM ${table}`,
    `SELECT force_checkpoint() FROM ${table}`,
    `SELECT write_parquet(?, ?) FROM ${table}`,
    `SELECT copy_file(?, ?) FROM ${table}`,
    `SELECT parquet_metadata(?) FROM ${table}`,
    `SELECT "http_get"(?) FROM ${table}`
  ])('rejects ungoverned function calls before rewrite: %s', (sql) => {
    expect(() => rewriteWorkspaceDatasetSql(sql, catalog())).toThrow(/functions are not allowed/);
  });
});
