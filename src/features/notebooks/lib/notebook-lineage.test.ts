import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { loadLineage, saveLineage } from './notebook-lineage.ts';

function memoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value)
  };
}

describe('notebook-lineage', () => {
  test('round-trips a lineage record, rejects garbage', () => {
    const storage = memoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    try {
      assert.equal(loadLineage('ds-1'), null);
      saveLineage({
        datasetId: 'ds-1',
        versionNumber: 4,
        cellCount: 2,
        cellHashes: ['ab12cd34', 'ef56ab78'],
        metricId: 'm-1',
        metricName: 'revenue',
        modelId: 'model-1',
        savedAt: '2026-11-12T00:00:00.000Z'
      });
      const loaded = loadLineage('ds-1');
      assert.ok(loaded);
      assert.equal(loaded!.versionNumber, 4);
      assert.equal(loaded!.cellCount, 2);
      assert.deepEqual(loaded!.cellHashes, ['ab12cd34', 'ef56ab78']);
      assert.equal(loaded!.metricName, 'revenue');
      assert.equal(loadLineage('ds-2'), null);
      storage.setItem('chainlake.dataPrep.lineage.ds-3', 'not-json');
      assert.equal(loadLineage('ds-3'), null);
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});
