import { describe, expect, test } from 'bun:test';

import { appTitleFromToolResult } from './thread-items';

describe('appTitleFromToolResult', () => {
  test('uses the title render_app reports', () => {
    expect(appTitleFromToolResult({ ok: true, appId: 'a', title: 'Sales' })).toBe('Sales');
  });

  test('falls back to the spec title for patch_app results (which carry no top-level title)', () => {
    expect(
      appTitleFromToolResult({ ok: true, appId: 'a', versionNo: 2, spec: { title: 'Sales v2' } })
    ).toBe('Sales v2');
  });

  test('uses a neutral label when no title is available', () => {
    expect(appTitleFromToolResult({ ok: true, appId: 'a' })).toBe('Untitled app');
  });
});
