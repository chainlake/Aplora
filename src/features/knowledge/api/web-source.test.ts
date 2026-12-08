// Web-source attribution join: domain extraction + fileId map.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { buildWebSourceMap, webSourceDomain } from './web-source.ts';

describe('webSourceDomain', () => {
  test('returns the lowercased host', () => {
    assert.equal(webSourceDomain('https://Example.com/market?q=1'), 'example.com');
    assert.equal(webSourceDomain('http://docs.example.org:8080/x'), 'docs.example.org');
  });

  test('returns null for missing or unparseable URLs', () => {
    assert.equal(webSourceDomain(null), null);
    assert.equal(webSourceDomain(''), null);
    assert.equal(webSourceDomain('not a url'), null);
  });
});

describe('buildWebSourceMap', () => {
  test('indexes files by fileId', () => {
    const map = buildWebSourceMap([
      { fileId: 'f-1', name: 'a', kind: 'document', originUrl: 'https://a.example/x', fetchedAt: '2026-11-01T00:00:00Z' }
    ]);
    assert.equal(map.get('f-1')?.originUrl, 'https://a.example/x');
    assert.equal(map.get('missing'), undefined);
  });
});
