// Data-prep request shapes: URL encoding, payload shape, and the rule that
// storage keys / buckets / credentials never appear in a browser request.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildPublishRequest,
  datasetPath,
  datasetsPath,
  datasetVersionPath,
  previewBody,
  previewPath,
  profileBody,
  profilePath,
  publishBody,
  publishPath,
  purgeConfirmBody,
  purgeRequestBody,
  purgeRequestPath
} from './paths.ts';
import type { DataPrepSourceRef } from './types.ts';

const uploadRef: DataPrepSourceRef = { id: 'upload_1', kind: 'upload', fileId: 'file-1' };
const sheetRef: DataPrepSourceRef = {
  id: 'upload_2_sheet_1',
  kind: 'upload',
  fileId: 'file-2',
  sheet: 'Orders'
};
const versionRef: DataPrepSourceRef = {
  id: 'dataset_1_v3',
  kind: 'dataset_version',
  datasetId: 'ds-1',
  versionId: 'v-3'
};

describe('data-prep request shapes', () => {
  test('dataset paths encode ids', () => {
    assert.equal(datasetsPath(), '/api/datasets');
    assert.equal(datasetPath('ds 1/x'), '/api/datasets/ds%201%2Fx');
    assert.equal(datasetVersionPath('ds 1', 'v/2'), '/api/datasets/ds%201/versions/v%2F2');
    assert.equal(profilePath(), '/api/datasets/profile');
    assert.equal(previewPath(), '/api/datasets/preview');
    assert.equal(purgeRequestPath('ds 1'), '/api/datasets/ds%201/purge-request');
  });

  test('publish targets the collection for new datasets and the versions route for follow-ups', () => {
    assert.equal(publishPath(), '/api/datasets');
    assert.equal(publishPath('ds-1'), '/api/datasets/ds-1/versions');
  });

  test('profile and preview bodies carry only structured references plus SQL', () => {
    assert.deepEqual(JSON.parse(profileBody([uploadRef, sheetRef, versionRef])), {
      sources: [uploadRef, sheetRef, versionRef]
    });
    assert.deepEqual(JSON.parse(previewBody([uploadRef], 'SELECT 1')), {
      sources: [uploadRef],
      sql: 'SELECT 1'
    });
    for (const body of [profileBody([uploadRef]), previewBody([uploadRef], 'SELECT 1')]) {
      assert.ok(!body.includes('storage_key'));
      assert.ok(!body.includes('s3://'));
      assert.ok(!body.includes('credential'));
    }
  });

  test('new-dataset publish body carries the exact name; version publish omits it', () => {
    assert.deepEqual(
      JSON.parse(publishBody({ name: 'Clean orders', sources: [uploadRef], sql: 'SELECT 1' })),
      { name: 'Clean orders', sources: [uploadRef], sql: 'SELECT 1' }
    );
    assert.deepEqual(
      JSON.parse(
        publishBody({
          name: 'Clean orders',
          description: 'Validated',
          sources: [uploadRef],
          sql: 'SELECT 1',
          datasetId: 'ds-1'
        })
      ),
      { description: 'Validated', sources: [uploadRef], sql: 'SELECT 1' }
    );
  });

  test('notebook publish body carries lineage and nothing else new', () => {
    assert.deepEqual(
      JSON.parse(
        publishBody({
          name: 'Lined',
          sources: [uploadRef],
          sql: 'SELECT 1',
          notebookId: 'nb-1',
          cellHashes: ['abc123'],
          metricId: 'm-1'
        })
      ),
      {
        name: 'Lined',
        sources: [uploadRef],
        sql: 'SELECT 1',
        notebookId: 'nb-1',
        cellHashes: ['abc123'],
        metricId: 'm-1'
      }
    );
  });

  test('publish attaches a fresh idempotency key per invocation', () => {
    const first = buildPublishRequest(
      { name: 'A', sources: [uploadRef], sql: 'SELECT 1' },
      'key-1'
    );
    const second = buildPublishRequest(
      { name: 'A', sources: [uploadRef], sql: 'SELECT 1' },
      'key-2'
    );
    assert.equal(first.method, 'POST');
    assert.equal(first.path, '/api/datasets');
    assert.notEqual(first.idempotencyKey, second.idempotencyKey);
    assert.equal(first.idempotencyKey, 'key-1');
  });

  test('purge bodies carry only the confirmation reference, never storage keys', () => {
    assert.deepEqual(JSON.parse(purgeRequestBody()), {});
    assert.deepEqual(JSON.parse(purgeRequestBody('v-2')), { versionId: 'v-2' });
    assert.deepEqual(JSON.parse(purgeConfirmBody('conf-1')), { confirmationId: 'conf-1' });
    assert.ok(!purgeConfirmBody('conf-1').includes('storage_key'));
  });
});
