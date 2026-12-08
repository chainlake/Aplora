import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { learningStateFor } from './learning-state.ts';

describe('learningStateFor', () => {
  test('maps gateway file status onto the learning lifecycle', () => {
    assert.equal(learningStateFor('processing'), 'learning');
    assert.equal(learningStateFor('ready'), 'learned');
    assert.equal(learningStateFor('failed'), 'failed');
    assert.equal(learningStateFor('ephemeral'), 'ephemeral');
  });
});
