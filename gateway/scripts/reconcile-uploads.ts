// Plan 010 one-time reconcile: merge pre-UPSERT duplicate upload rows.
//
// Before the (org_id, table_slug) UPSERT, every upload minted a fresh row, so
// one spreadsheet re-uploaded N times is N rows. This script finds every
// (org_id, lower(name)) group with > 1 row, keeps the newest `created_at`
// row, and deletes the older rows plus their raw S3 objects.
//
// Safety rules (never auto-delete blindly):
//   * The kept row must have a non-empty schema (`schema_json.sheets`) — for
//     table rows lacking one the script re-runs connector `/files/parse`
//     (with the canonical `derived/<orgId>/<slug>` prefix) and stores the
//     result; if that fails the group is logged and SKIPPED.
//   * Non-table kept rows without schema are fine (documents/images have no
//     schema by contract) and proceed to deletion of older dupes.
//   * DRY-RUN BY DEFAULT: without `--apply` nothing is written or deleted;
//     the script only prints the per-group plan + summary.
//
// Connection: same Postgres wiring as scripts/apply-pg-schema.ts
// (CHAINLAKE_PG_URL wins, else the in-cluster split vars via
// buildDatabaseUrlFromEnv). S3 uses the gateway runtime MINIO_* vars.
// Connector parse uses CONNECTOR_ORIGIN (else the shared default) with
// X-Internal-Token from CONNECTOR_INTERNAL_TOKEN when set.
//
// Usage:
//   bun scripts/reconcile-uploads.ts [--apply]
//
// Live run is operator-driven (not part of CI); the grouping/keeper
// selection is unit-tested in src/api/agent-files.test.ts against the
// bun:sqlite harness via the exported helpers below.
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import postgres from 'postgres';
import { tableSlugFor } from '../src/api/agent-files';
import { DEFAULT_CONNECTOR_URL } from '../src/connectors/connector';
import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';

export interface ReconcileUploadRow {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  mime: string;
  size_bytes: number;
  storage_key: string;
  table_slug: string | null;
  kind: string;
  status: string;
  schema_json: string | null;
  expires_at: string;
  created_at: string;
}

export interface DuplicateGroup {
  orgId: string;
  nameKey: string;
  rowsNewestFirst: ReconcileUploadRow[];
}

/** Group rows by (org_id, lower(name)); return only groups with > 1 row. */
export function findDuplicateGroups(rows: ReconcileUploadRow[]): DuplicateGroup[] {
  const byKey = new Map<string, ReconcileUploadRow[]>();
  for (const row of rows) {
    // NUL separator: org ids and file names may both contain spaces.
    const key = `${row.org_id}\u0000${row.name.toLowerCase()}`;
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  const groups: DuplicateGroup[] = [];
  for (const [key, members] of byKey) {
    if (members.length < 2) continue;
    const [orgId = '', nameKey = ''] = key.split('\u0000');
    // Keeper = newest created_at; id tiebreak keeps selection deterministic.
    const rowsNewestFirst = [...members].sort((a, b) =>
      a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? 1 : -1
    );
    groups.push({ orgId, nameKey, rowsNewestFirst });
  }
  groups.sort((a, b) => (a.orgId === b.orgId ? (a.nameKey < b.nameKey ? -1 : 1) : a.orgId < b.orgId ? -1 : 1));
  return groups;
}

/** True when schema_json holds at least one sheet entry. */
export function hasUsableSchema(schemaJson: string | null): boolean {
  if (!schemaJson) return false;
  try {
    const parsed: unknown = JSON.parse(schemaJson);
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { sheets?: unknown }).sheets) &&
      (parsed as { sheets: unknown[] }).sheets.length > 0
    );
  } catch {
    return false;
  }
}

async function reparseKeeperSchema(row: ReconcileUploadRow, bucket: string): Promise<string | null> {
  // Best-effort re-parse of a table keeper missing its schema so the group
  // is never auto-deleted on an empty-schema keeper. Materializes the
  // canonical org-scoped derived keys for this slug.
  const baseUrl = process.env.CONNECTOR_ORIGIN || DEFAULT_CONNECTOR_URL;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.CONNECTOR_INTERNAL_TOKEN) headers['X-Internal-Token'] = process.env.CONNECTOR_INTERNAL_TOKEN;
  const slug = row.table_slug || tableSlugFor(row.name);
  try {
    const response = await fetch(`${baseUrl}/files/parse`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        bucket,
        key: row.storage_key,
        mime: row.mime,
        derivedPrefix: `derived/${row.org_id}/${slug}`
      }),
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) return null;
    const parsed = (await response.json()) as Record<string, unknown>;
    if (parsed?.kind !== 'table' || !Array.isArray(parsed?.columns)) return null;
    const sheets = [
      {
        name: row.name,
        columns: parsed.columns,
        rowCount: parsed.row_count ?? 0,
        previewRows: parsed.preview_rows ?? [],
        derivedKey: parsed.derived_key ?? null
      }
    ];
    return JSON.stringify({ sheets });
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: bun scripts/reconcile-uploads.ts [--apply]\n\nWithout --apply this is a dry run: groups are printed, nothing is written or deleted.');
    return;
  }
  const apply = args.has('--apply');

  const bucket = process.env.MINIO_BUCKET;
  if (!bucket) {
    console.error('MINIO_BUCKET is not set; refusing to run (S3 deletes need an explicit bucket).');
    process.exit(1);
  }
  const s3 = new S3Client({
    endpoint: process.env.MINIO_ENDPOINT,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.MINIO_ACCESS_KEY ?? '',
      secretAccessKey: process.env.MINIO_SECRET_KEY ?? ''
    }
  });

  const explicitUrl = process.env.CHAINLAKE_PG_URL;
  const sql = explicitUrl
    ? postgres(explicitUrl, { ssl: 'require', max: 1 })
    : postgres(buildDatabaseUrlFromEnv(), { max: 1 });

  try {
    const rows = await sql<ReconcileUploadRow[]>`
      SELECT id, org_id, user_id, name, mime, size_bytes, storage_key, table_slug,
             kind, status, schema_json, expires_at, created_at
        FROM agent_uploads
       ORDER BY org_id, lower(name), created_at DESC`;
    const groups = findDuplicateGroups(rows);
    let deletedRows = 0;
    let skippedGroups = 0;
    console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${rows.length} upload rows, ${groups.length} duplicate (org, name) group(s).`);
    for (const group of groups) {
      const [keeper, ...older] = group.rowsNewestFirst as [ReconcileUploadRow, ...ReconcileUploadRow[]];
      if (!hasUsableSchema(keeper.schema_json)) {
        if (keeper.kind === 'table') {
          const refreshed = await reparseKeeperSchema(keeper, bucket);
          if (!refreshed) {
            console.log(`SKIP org=${group.orgId} name="${group.nameKey}": keeper ${keeper.id} has no schema and re-parse failed — never auto-delete.`);
            skippedGroups++;
            continue;
          }
          console.log(`${apply ? 'Re-parsed' : 'Would re-parse'} keeper ${keeper.id} schema (${older.length} older row(s) to drop).`);
          if (apply) {
            await sql`UPDATE agent_uploads SET schema_json = ${refreshed} WHERE id = ${keeper.id}`;
          }
        } else {
          console.log(`Keeper ${keeper.id} (kind=${keeper.kind}) has no schema by contract — proceeding.`);
        }
      }
      // Backfill the slug on the keeper when a legacy row never got one, so
      // the UPSERT partial unique index covers it going forward. Collisions
      // (two keepers, one slug) surface as a constraint error, not a merge.
      const keeperSlug = keeper.table_slug || tableSlugFor(keeper.name);
      if (apply && !keeper.table_slug) {
        try {
          await sql`UPDATE agent_uploads SET table_slug = ${keeperSlug} WHERE id = ${keeper.id}`;
        } catch (error) {
          console.log(`SKIP org=${group.orgId} name="${group.nameKey}": keeper slug backfill failed (${error instanceof Error ? error.message : error}).`);
          skippedGroups++;
          continue;
        }
      }
      for (const victim of older) {
        console.log(`${apply ? 'Deleting' : 'Would delete'} row ${victim.id} (created ${victim.created_at}, key ${victim.storage_key}) — keeper is ${keeper.id}.`);
        if (!apply) continue;
        try {
          await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: victim.storage_key }));
        } catch (error) {
          const name = error instanceof Error ? error.name : '';
          if (name !== 'NotFound' && name !== 'NoSuchKey') throw error;
        }
        await sql`DELETE FROM agent_uploads WHERE id = ${victim.id}`;
        deletedRows++;
      }
    }
    console.log(
      `${apply ? 'Done' : 'Dry run complete'}: ${groups.length} group(s), ${deletedRows} row(s) ${apply ? 'deleted' : 'would be deleted'}, ${skippedGroups} group(s) skipped.`
    );
  } finally {
    await sql.end();
  }
}

// Only run when executed directly (`bun scripts/reconcile-uploads.ts`);
// importing this module (e.g. unit tests for findDuplicateGroups) must not
// connect anywhere or exit the process.
if (import.meta.main) {
  await main();
}
