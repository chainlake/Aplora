// F1 (post-review) orphan cleanup: derived session text + docling result
// caches whose source upload row is gone (missed by the pre-F1 delete and
// purge paths, which only removed raw/parquet/parsed artifacts).
//
// Matches, per key:
//   derived/<orgId>/session/<fileId>/text.json  -> orphan iff no
//      agent_uploads row with that id exists (any org).
//   derived/<orgId>/<slug>/docling-result.json and
//   derived/<orgId>/<slug>/docling-result-ocr.json -> orphan iff no live
//      agent_uploads row in that org maps to the slug (same rule as the
//      delete guard: table_slug = slug OR tableSlugFor(name) = slug).
//
// DRY-RUN BY DEFAULT: prints candidates + bytes, deletes nothing.
// --apply performs the deletes. Never touches keys with a live upload row.
//
// Usage:
//   MINIO_ENDPOINT=... MINIO_BUCKET=... MINIO_ACCESS_KEY=... MINIO_SECRET_KEY=...
//   CHAINLAKE_PG_URL=... bun scripts/cleanup-orphan-derived.ts [--apply]

import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import postgres from 'postgres';

import { buildDatabaseUrlFromEnv } from '../src/lib/db-postgres-adapter';
import { tableSlugFor } from '../src/api/agent-files';

export interface OrphanS3Object {
  key: string;
  size: number;
}

export interface OrphanPlan {
  textJson: OrphanS3Object[];
  doclingJson: OrphanS3Object[];
}

export interface CleanupResult {
  dryRun: boolean;
  textJson: { count: number; bytes: number };
  doclingJson: { count: number; bytes: number };
  deleted: number;
}

/** Minimal surface the planner needs (S3 listing + upload rows). */
export interface OrphanDeps {
  listAll(prefix: string): Promise<OrphanS3Object[]>;
  listUploads(): Promise<{ id: string; org_id: string; name: string; table_slug: string | null }[]>;
  deleteKeys(keys: string[]): Promise<void>;
}

const TEXT_JSON_RE = /^derived\/([^/]+)\/session\/([^/]+)\/text\.json$/;
const DOCLING_RE = /^derived\/([^/]+)\/([^/]+)\/docling-result(-ocr)?\.json$/;

export function planOrphans(
  objects: OrphanS3Object[],
  uploads: { id: string; org_id: string; name: string; table_slug: string | null }[]
): OrphanPlan {
  const liveIds = new Set(uploads.map((u) => u.id));
  const slugsByOrg = new Map<string, Set<string>>();
  for (const u of uploads) {
    let set = slugsByOrg.get(u.org_id);
    if (!set) {
      set = new Set();
      slugsByOrg.set(u.org_id, set);
    }
    if (u.table_slug) set.add(u.table_slug);
    set.add(tableSlugFor(u.name));
  }
  const plan: OrphanPlan = { textJson: [], doclingJson: [] };
  for (const obj of objects) {
    const text = TEXT_JSON_RE.exec(obj.key);
    if (text) {
      if (!liveIds.has(text[2]!)) plan.textJson.push(obj);
      continue;
    }
    const docling = DOCLING_RE.exec(obj.key);
    if (docling) {
      const slugs = slugsByOrg.get(docling[1]!);
      if (!slugs || !slugs.has(docling[2]!)) plan.doclingJson.push(obj);
    }
  }
  return plan;
}

const sumBytes = (objs: OrphanS3Object[]): number => objs.reduce((n, o) => n + o.size, 0);

export async function runCleanup(deps: OrphanDeps, apply: boolean): Promise<CleanupResult> {
  const [objects, uploads] = await Promise.all([deps.listAll('derived/'), deps.listUploads()]);
  const plan = planOrphans(objects, uploads);
  const result: CleanupResult = {
    dryRun: !apply,
    textJson: { count: plan.textJson.length, bytes: sumBytes(plan.textJson) },
    doclingJson: { count: plan.doclingJson.length, bytes: sumBytes(plan.doclingJson) },
    deleted: 0
  };
  if (apply) {
    const keys = [...plan.textJson, ...plan.doclingJson].map((o) => o.key);
    // S3 DeleteObjects caps at 1000 keys per call.
    for (let i = 0; i < keys.length; i += 1000) {
      const chunk = keys.slice(i, i + 1000);
      if (chunk.length) await deps.deleteKeys(chunk);
    }
    result.deleted = keys.length;
  }
  return result;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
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
    ? postgres(explicitUrl, { max: 1 })
    : postgres(buildDatabaseUrlFromEnv(), { max: 1 });
  try {
    const deps: OrphanDeps = {
      async listAll(prefix: string): Promise<OrphanS3Object[]> {
        const out: OrphanS3Object[] = [];
        let token: string | undefined;
        do {
          const page = await s3.send(
            new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000 })
          );
          for (const obj of page.Contents ?? []) {
            if (obj.Key) out.push({ key: obj.Key, size: obj.Size ?? 0 });
          }
          token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
        return out;
      },
      async listUploads() {
        return sql<{ id: string; org_id: string; name: string; table_slug: string | null }[]>`
          SELECT id, org_id, name, table_slug FROM agent_uploads`;
      },
      async deleteKeys(keys: string[]): Promise<void> {
        await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
      }
    };
    const result = await runCleanup(deps, apply);
    const total = result.textJson.count + result.doclingJson.count;
    const totalBytes = result.textJson.bytes + result.doclingJson.bytes;
    console.log(
      `${result.dryRun ? 'DRY RUN' : 'APPLY'}: ${total} orphan object(s), ${(totalBytes / 1048576).toFixed(2)} MiB ` +
        `(text.json: ${result.textJson.count}/${(result.textJson.bytes / 1024).toFixed(1)} KiB, ` +
        `docling-result: ${result.doclingJson.count}/${(result.doclingJson.bytes / 1024).toFixed(1)} KiB)` +
        (result.dryRun ? ' — re-run with --apply to delete.' : ` — deleted ${result.deleted}.`)
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  await main();
}
