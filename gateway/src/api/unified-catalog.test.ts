import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Env, Identity } from '../types';
import { __setS3ClientForTests, __setDocumentAutoIndexForTests } from './agent-files';
import { handleKnowledge } from './knowledge';
import { handleVolumes } from './volumes';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'migrations');

function makeDb(sqlite: Database): Env['DB'] {
  function prepare(sql: string) {
    function bound(args: unknown[]) {
      return {
        async first<T>(): Promise<T | null> {
          return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
        },
        async run(): Promise<{ meta: { changes: number } }> {
          const result = sqlite.prepare(sql).run(...(args as never[]));
          return { meta: { changes: result.changes } };
        }
      };
    }
    return {
      bind(...args: unknown[]) { return bound(args); },
      first<T>() { return bound([]).first<T>(); },
      all<T>() { return bound([]).all<T>(); },
      run() { return bound([]).run(); }
    };
  }
  return {
    prepare,
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    }
  } as unknown as Env['DB'];
}

function applyMigrations(sqlite: Database): void {
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
}

function actor(orgId = 'org-a', sub = 'user-a'): Identity {
  return {
    sub,
    orgId,
    organizationId: orgId,
    organizationRole: 'org:member',
    organizations: [{ id: orgId, role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

function knowledgeRequest(method: string, path: string, body?: unknown): { req: Request; url: URL } {
  const url = new URL(`https://gateway.test${path}`);
  const req = new Request(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { req, url };
}

function volumesRequest(method: string, path: string, body?: unknown): { req: Request; url: URL } {
  return knowledgeRequest(method, path, body);
}

async function seedUpload(
  env: Env,
  opts: { name?: string; mime?: string; kind?: string; orgId?: string; sub?: string } = {}
): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO agent_uploads (id, org_id, user_id, name, mime, size_bytes, storage_key, kind, status, expires_at, created_at, source, is_ephemeral)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, 'knowledge_page', 0)`
  )
    .bind(
      id,
      opts.orgId ?? 'org-a',
      opts.sub ?? 'user-a',
      opts.name ?? 'report.pdf',
      opts.mime ?? 'application/pdf',
      100,
      `agent-uploads/org-a/user-a/${id}/report.pdf`,
      opts.kind ?? 'document',
      new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      now
    )
    .run();
  return id;
}

describe('unified catalog backend', () => {
  let sqlite: Database;
  let env: Env;
  let s3Deletes: string[];

  beforeEach(() => {
    sqlite = new Database(':memory:');
    applyMigrations(sqlite);
    // The sqlite chain never creates the partial unique index backing the
    // storeSingleUpload UPSERT (it lives only in migrations-pg) — same gap
    // the web-ingestion suite fills with explicit DDL.
    sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_uploads_org_slug ON agent_uploads (org_id, table_slug) WHERE table_slug IS NOT NULL');
    env = { DB: makeDb(sqlite) } as unknown as Env;
    s3Deletes = [];
    __setS3ClientForTests({
      async send(command: unknown): Promise<unknown> {
        const name = (command as { constructor: { name: string } }).constructor.name;
        if (name === 'PutObjectCommand') return {};
        if (name === 'DeleteObjectCommand') {
          s3Deletes.push((command as { input: { Key: string } }).input.Key);
          return {};
        }
        throw new Error(`unexpected S3 command: ${name}`);
      }
    });
    __setDocumentAutoIndexForTests(false);
  });

  async function list(params = ''): Promise<any> {
    const { req, url } = knowledgeRequest('GET', `/api/knowledge/files${params}`);
    return (await handleKnowledge(env, actor(), req, url).then((r) => r.json())) as any;
  }

  test('upload with autoIndex=0 stores unbound with no index row', async () => {
    const form = new FormData();
    form.append('files', new File(['hello world'], 'notes.pdf', { type: 'application/pdf' }));
    form.append('autoIndex', '0');
    const url = new URL('https://gateway.test/api/knowledge/files');
    const res = await handleKnowledge(env, actor(), new Request(url, { method: 'POST', body: form }), url);
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { files: Array<{ ok: boolean; id: string }> } };
    expect(payload.data.files[0]?.ok).toBe(true);
    const fileId = payload.data.files[0]!.id;

    const binding = await env.DB.prepare('SELECT * FROM knowledge_bindings WHERE file_id = ?')
      .bind(fileId)
      .first();
    expect(binding).toBeNull();
    const doc = await env.DB.prepare('SELECT * FROM documents WHERE file_id = ?').bind(fileId).first();
    expect(doc).toBeNull();

    const listed = await list();
    const row = listed.data.files.find((f: any) => f.fileId === fileId);
    expect(row.knowledgeBound).toBe(false);
  });

  test('upload default creates an active binding for documents', async () => {
    const form = new FormData();
    form.append('files', new File(['hello world'], 'notes.pdf', { type: 'application/pdf' }));
    const url = new URL('https://gateway.test/api/knowledge/files');
    const res = await handleKnowledge(env, actor(), new Request(url, { method: 'POST', body: form }), url);
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { files: Array<{ ok: boolean; id: string }> } };
    const fileId = payload.data.files[0]!.id;
    const binding = await env.DB.prepare('SELECT status FROM knowledge_bindings WHERE file_id = ?')
      .bind(fileId)
      .first<{ status: string }>();
    expect(binding?.status).toBe('active');
  });

  test('bind starts indexing, unbind removes index data but keeps the file', async () => {
    const fileId = await seedUpload(env, {});
    // Bind: no ready documents row, so a fresh parse is enqueued (detached
    // kick is disabled in tests — the row itself proves the start).
    const { req: bindReq, url: bindUrl } = knowledgeRequest('POST', `/api/knowledge/files/${fileId}/bind`);
    const bindRes = await handleKnowledge(env, actor(), bindReq, bindUrl);
    expect(bindRes.status).toBe(202);
    const binding = await env.DB.prepare('SELECT status FROM knowledge_bindings WHERE file_id = ?')
      .bind(fileId)
      .first<{ status: string }>();
    expect(binding?.status).toBe('active');
    const doc = await env.DB.prepare('SELECT status FROM documents WHERE file_id = ?')
      .bind(fileId)
      .first<{ status: string }>();
    expect(doc?.status).toBe('parsing');

    const { req: getReq, url: getUrl } = knowledgeRequest('GET', `/api/knowledge/files/${fileId}/binding`);
    const bindingPayload = (await (await handleKnowledge(env, actor(), getReq, getUrl)).json()) as any;
    expect(bindingPayload.data.bound).toBe(true);
    expect(bindingPayload.data.processing.status).toBe('parsing');

    // Unbind: derived index data goes, the original file stays.
    const { req: unbindReq, url: unbindUrl } = knowledgeRequest('POST', `/api/knowledge/files/${fileId}/unbind`);
    const unbindRes = await handleKnowledge(env, actor(), unbindReq, unbindUrl);
    expect(unbindRes.status).toBe(200);
    expect(
      await env.DB.prepare('SELECT id FROM documents WHERE file_id = ?').bind(fileId).first()
    ).toBeNull();
    expect(
      await env.DB.prepare('SELECT id FROM agent_uploads WHERE id = ?').bind(fileId).first()
    ).not.toBeNull();
    // Original object key untouched (only derived keys would be deleted).
    expect(s3Deletes.some((key) => key.includes(fileId) && !key.includes('derived'))).toBe(false);

    const relisted = await list();
    expect(relisted.data.files.find((f: any) => f.fileId === fileId).knowledgeBound).toBe(false);

    const bindingAfter = await env.DB.prepare('SELECT status FROM knowledge_bindings WHERE file_id = ?')
      .bind(fileId)
      .first<{ status: string }>();
    expect(bindingAfter?.status).toBe('removed');
  });

  test('bind rejects tables and foreign files', async () => {
    const tableId = await seedUpload(env, { name: 'data.csv', mime: 'text/csv', kind: 'table' });
    const { req, url } = knowledgeRequest('POST', `/api/knowledge/files/${tableId}/bind`);
    expect((await handleKnowledge(env, actor(), req, url)).status).toBe(422);

    const foreignId = await seedUpload(env, { orgId: 'org-b', sub: 'user-b' });
    const foreign = knowledgeRequest('POST', `/api/knowledge/files/${foreignId}/bind`);
    expect((await handleKnowledge(env, actor(), foreign.req, foreign.url)).status).toBe(404);
  });

  test('PATCH description round-trips through list and detail', async () => {
    const fileId = await seedUpload(env, {});
    const { req, url } = knowledgeRequest('PATCH', `/api/knowledge/files/${fileId}`, {
      description: 'Quarterly risk review source'
    });
    expect((await handleKnowledge(env, actor(), req, url)).status).toBe(200);
    const listed = await list();
    expect(listed.data.files.find((f: any) => f.fileId === fileId).description).toBe(
      'Quarterly risk review source'
    );
  });

  test('volume folders: create, move, scope, rename cascade, guarded delete', async () => {
    const v = volumesRequest('POST', '/api/volumes/folders', { name: 'Reports' });
    const created = (await (await handleVolumes(env, actor(), v.req, v.url)).json()) as any;
    expect(created.data.folder.path).toBe('/Reports');
    const rootId = created.data.folder.id as string;

    const child = volumesRequest('POST', '/api/volumes/folders', { name: 'Q1', parentId: rootId });
    const createdChild = (await (await handleVolumes(env, actor(), child.req, child.url)).json()) as any;
    expect(createdChild.data.folder.path).toBe('/Reports/Q1');
    const childId = createdChild.data.folder.id as string;

    // Duplicate name under the same parent → 409.
    const dup = volumesRequest('POST', '/api/volumes/folders', { name: 'Q1', parentId: rootId });
    expect((await handleVolumes(env, actor(), dup.req, dup.url)).status).toBe(409);

    const fileId = await seedUpload(env, {});
    const move = volumesRequest('POST', '/api/volumes/files/move', { ids: [fileId], folderId: childId });
    const moved = (await (await handleVolumes(env, actor(), move.req, move.url)).json()) as any;
    expect(moved.data.moved).toBe(1);

    expect((await list('?folderId=root')).data.files).toHaveLength(0);
    expect((await list(`?folderId=${childId}`)).data.files.map((f: any) => f.fileId)).toEqual([fileId]);

    // Rename cascades the materialized child path.
    const rename = volumesRequest('PATCH', `/api/volumes/folders/${rootId}`, { name: 'Annual' });
    const renamed = (await (await handleVolumes(env, actor(), rename.req, rename.url)).json()) as any;
    expect(renamed.data.folder.path).toBe('/Annual');
    const tree = volumesRequest('GET', '/api/volumes/folders');
    const folders = ((await (await handleVolumes(env, actor(), tree.req, tree.url)).json()) as any).data.folders;
    expect(folders.find((f: any) => f.id === childId).path).toBe('/Annual/Q1');
    expect(folders.find((f: any) => f.id === childId).fileCount).toBe(1);

    // Non-empty delete is refused; empty delete succeeds.
    const delFull = volumesRequest('DELETE', `/api/volumes/folders/${rootId}`);
    expect((await handleVolumes(env, actor(), delFull.req, delFull.url)).status).toBe(409);
    const backToRoot = volumesRequest('POST', '/api/volumes/files/move', { ids: [fileId], folderId: null });
    await handleVolumes(env, actor(), backToRoot.req, backToRoot.url);
    const delChild = volumesRequest('DELETE', `/api/volumes/folders/${childId}`);
    expect((await handleVolumes(env, actor(), delChild.req, delChild.url)).status).toBe(200);

    // Cross-org isolation.
    const foreign = volumesRequest('GET', '/api/volumes/folders');
    const foreignFolders = ((await (await handleVolumes(env, actor('org-b', 'user-b'), foreign.req, foreign.url)).json()) as any)
      .data.folders;
    expect(foreignFolders).toHaveLength(0);
    const foreignMove = volumesRequest('POST', '/api/volumes/files/move', { ids: [fileId], folderId: rootId });
    // Another workspace's folder is invisible → 404, nothing moves.
    const foreignMoveRes = await handleVolumes(env, actor('org-b', 'user-b'), foreignMove.req, foreignMove.url);
    expect(foreignMoveRes.status).toBe(404);
  });

  test('list bound filter separates bound from unbound files', async () => {
    const boundId = await seedUpload(env, { name: 'bound.pdf' });
    const unboundId = await seedUpload(env, { name: 'free.pdf' });
    await env.DB.prepare(
      `INSERT INTO knowledge_bindings (id, org_id, file_id, status, created_by, created_at, updated_at)
       VALUES (?, 'org-a', ?, 'active', 'user-a', ?, ?)`
    )
      .bind(crypto.randomUUID(), boundId, new Date().toISOString(), new Date().toISOString())
      .run();
    expect((await list('?bound=true')).data.files.map((f: any) => f.fileId)).toEqual([boundId]);
    expect((await list('?bound=false')).data.files.map((f: any) => f.fileId)).toEqual([unboundId]);
  });
});
