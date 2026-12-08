import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Env, Identity } from '../types';
import { handleNotebooks, parseCells } from './notebooks';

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
  const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
}

function actor(orgId = 'org-a', sub = 'user-a'): Identity {
  return {
    sub,
    orgId,
    organizationRole: 'org:member',
    organizations: [{ id: orgId, role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

function request(method: string, path: string, body?: unknown): Request {
  return new Request(`https://gateway.test${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function payload(response: Response): Promise<any> {
  return response.json();
}

describe('workspace notebooks', () => {
  let sqlite: Database;
  let env: Env;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    applyMigrations(sqlite);
    env = { DB: makeDb(sqlite) } as unknown as Env;
  });

  test('create, read, list, patch, delete lifecycle', async () => {
    const created = await payload(
      await handleNotebooks(env, actor(), request('POST', '/api/notebooks', {
        title: 'Orders cleanup',
        description: 'dedupe + typing',
        cells: [
          { id: 'c1', kind: 'markdown', content: '# plan' },
          { id: 'c2', kind: 'sql', content: 'SELECT 1' }
        ]
      }), new URL('https://gateway.test/api/notebooks'))
    );
    expect(created.success).toBe(true);
    const notebook = created.data.notebook;
    expect(notebook.title).toBe('Orders cleanup');
    expect(notebook.cells.map((c: any) => c.id)).toEqual(['c1', 'c2']);
    expect(notebook.datasetId).toBeNull();

    const fetched = await payload(
      await handleNotebooks(env, actor(), request('GET', `/api/notebooks/${notebook.id}`), new URL(`https://gateway.test/api/notebooks/${notebook.id}`))
    );
    expect(fetched.data.notebook.id).toBe(notebook.id);

    const listed = await payload(
      await handleNotebooks(env, actor(), request('GET', '/api/notebooks'), new URL('https://gateway.test/api/notebooks'))
    );
    expect(listed.data.notebooks).toHaveLength(1);

    const patched = await payload(
      await handleNotebooks(env, actor(), request('PATCH', `/api/notebooks/${notebook.id}`, {
        title: 'Orders cleanup v2',
        description: null,
        cells: [{ id: 'c1', kind: 'markdown', content: '# rewritten' }]
      }), new URL(`https://gateway.test/api/notebooks/${notebook.id}`))
    );
    expect(patched.data.notebook.title).toBe('Orders cleanup v2');
    expect(patched.data.notebook.description).toBeNull();
    expect(patched.data.notebook.cells).toHaveLength(1);

    const deleted = await payload(
      await handleNotebooks(env, actor(), request('DELETE', `/api/notebooks/${notebook.id}`), new URL(`https://gateway.test/api/notebooks/${notebook.id}`))
    );
    expect(deleted.data.deleted).toBe(true);
    const afterDelete = await handleNotebooks(env, actor(), request('GET', `/api/notebooks/${notebook.id}`), new URL(`https://gateway.test/api/notebooks/${notebook.id}`));
    expect(afterDelete.status).toBe(404);
  });

  test('org isolation: another org cannot read, patch, or delete', async () => {
    const created = await payload(
      await handleNotebooks(env, actor('org-a'), request('POST', '/api/notebooks', { title: 'Secret' }), new URL('https://gateway.test/api/notebooks'))
    );
    const id = created.data.notebook.id;
    const foreign = actor('org-b', 'user-b');

    const read = await handleNotebooks(env, foreign, request('GET', `/api/notebooks/${id}`), new URL(`https://gateway.test/api/notebooks/${id}`));
    expect(read.status).toBe(404);

    const patched = await handleNotebooks(env, foreign, request('PATCH', `/api/notebooks/${id}`, { title: 'Hijack' }), new URL(`https://gateway.test/api/notebooks/${id}`));
    expect(patched.status).toBe(404);

    const deleted = await handleNotebooks(env, foreign, request('DELETE', `/api/notebooks/${id}`), new URL(`https://gateway.test/api/notebooks/${id}`));
    expect(deleted.status).toBe(404);

    const foreignList = await payload(
      await handleNotebooks(env, foreign, request('GET', '/api/notebooks'), new URL('https://gateway.test/api/notebooks'))
    );
    expect(foreignList.data.notebooks).toHaveLength(0);
  });

  test('invalid cells and titles are rejected', async () => {
    const badCells = await payload(
      await handleNotebooks(env, actor(), request('POST', '/api/notebooks', {
        title: 'ok',
        cells: [{ id: 'c1', kind: 'python', content: 'x' }]
      }), new URL('https://gateway.test/api/notebooks'))
    );
    expect(badCells.success).toBe(false);

    const duplicateIds = await payload(
      await handleNotebooks(env, actor(), request('POST', '/api/notebooks', {
        title: 'ok',
        cells: [
          { id: 'c1', kind: 'sql', content: 'SELECT 1' },
          { id: 'c1', kind: 'sql', content: 'SELECT 2' }
        ]
      }), new URL('https://gateway.test/api/notebooks'))
    );
    expect(duplicateIds.success).toBe(false);

    const emptyTitle = await payload(
      await handleNotebooks(env, actor(), request('POST', '/api/notebooks', { title: '   ' }), new URL('https://gateway.test/api/notebooks'))
    );
    expect(emptyTitle.success).toBe(false);

    expect(parseCells('nope')).toBeNull();
    expect(parseCells([{ id: 'c1', kind: 'sql', content: 'x'.repeat(100_001) }])).toBeNull();
  });

  test('list search filters by title and respects limit', async () => {
    for (const title of ['Orders cleanup', 'Web events', 'Billing facts']) {
      await handleNotebooks(env, actor(), request('POST', '/api/notebooks', { title }), new URL('https://gateway.test/api/notebooks'));
    }
    const found = await payload(
      await handleNotebooks(env, actor(), request('GET', '/api/notebooks?q=orders'), new URL('https://gateway.test/api/notebooks?q=orders'))
    );
    expect(found.data.notebooks.map((n: any) => n.title)).toEqual(['Orders cleanup']);

    const limited = await payload(
      await handleNotebooks(env, actor(), request('GET', '/api/notebooks?limit=2'), new URL('https://gateway.test/api/notebooks?limit=2'))
    );
    expect(limited.data.notebooks).toHaveLength(2);
  });
});
