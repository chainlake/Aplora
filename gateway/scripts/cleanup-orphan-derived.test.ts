// cleanup-orphan-derived planner: pure matching logic, no S3/PG.

import { describe, expect, test } from 'bun:test';

import { planOrphans, runCleanup, type OrphanDeps, type OrphanS3Object } from './cleanup-orphan-derived';

function obj(key: string, size = 100): OrphanS3Object {
  return { key, size };
}

describe('planOrphans', () => {
  test('text.json without a live upload row is an orphan', () => {
    const plan = planOrphans(
      [obj('derived/o1/session/f-live/text.json'), obj('derived/o1/session/f-gone/text.json')],
      [{ id: 'f-live', org_id: 'o1', name: 'a.pdf', table_slug: null }]
    );
    expect(plan.textJson.map((o) => o.key)).toEqual(['derived/o1/session/f-gone/text.json']);
    expect(plan.doclingJson).toEqual([]);
  });

  test('docling results survive while any same-org/same-slug upload lives', () => {
    const objects = [
      obj('derived/o1/my_report/docling-result.json'),
      obj('derived/o1/my_report/docling-result-ocr.json'),
      obj('derived/o1/other/docling-result.json')
    ];
    const uploads = [{ id: 'f1', org_id: 'o1', name: 'My Report.pdf', table_slug: null }];
    const plan = planOrphans(objects, uploads);
    expect(plan.doclingJson.map((o) => o.key)).toEqual(['derived/o1/other/docling-result.json']);
  });

  test('unrelated keys are ignored', () => {
    const plan = planOrphans([obj('derived/o1/sales/data.parquet'), obj('agent-uploads/o1/u/f/raw.pdf')], []);
    expect(plan.textJson).toEqual([]);
    expect(plan.doclingJson).toEqual([]);
  });
});

describe('runCleanup', () => {
  function makeDeps(objects: OrphanS3Object[], uploads: { id: string; org_id: string; name: string; table_slug: string | null }[]): { deps: OrphanDeps; deleted: string[][] } {
    const deleted: string[][] = [];
    return {
      deps: {
        async listAll(): Promise<OrphanS3Object[]> {
          return objects;
        },
        async listUploads() {
          return uploads;
        },
        async deleteKeys(keys: string[]): Promise<void> {
          deleted.push(keys);
        }
      },
      deleted
    };
  }

  test('dry-run reports but deletes nothing', async () => {
    const { deps, deleted } = makeDeps(
      [obj('derived/o1/session/f-gone/text.json', 2048)],
      []
    );
    const result = await runCleanup(deps, false);
    expect(result.dryRun).toBe(true);
    expect(result.textJson).toEqual({ count: 1, bytes: 2048 });
    expect(deleted).toEqual([]);
    expect(result.deleted).toBe(0);
  });

  test('apply deletes only orphans', async () => {
    const { deps, deleted } = makeDeps(
      [obj('derived/o1/session/f-gone/text.json'), obj('derived/o1/session/f-live/text.json')],
      [{ id: 'f-live', org_id: 'o1', name: 'a.pdf', table_slug: null }]
    );
    const result = await runCleanup(deps, true);
    expect(result.dryRun).toBe(false);
    expect(result.deleted).toBe(1);
    expect(deleted).toEqual([['derived/o1/session/f-gone/text.json']]);
  });
});
