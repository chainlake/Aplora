import { describe, expect, test } from 'bun:test';

import { buildActiveAppSection } from './system-prompt';

describe('buildActiveAppSection', () => {
  test('is empty when the thread has no app yet', () => {
    expect(buildActiveAppSection(null)).toBe('');
  });

  test('names the active app and its latest version', () => {
    const section = buildActiveAppSection({
      appId: 'app-1',
      title: 'Sales dashboard',
      latestVersion: 3
    });
    expect(section).toContain('app-1');
    expect(section).toContain('Sales dashboard');
    expect(section).toContain('version 3');
  });

  test('routes changes to get_app_spec + patch_app and forbids re-rendering the same app', () => {
    const section = buildActiveAppSection({
      appId: 'app-1',
      title: 'Sales dashboard',
      latestVersion: 3
    });
    expect(section).toContain('get_app_spec');
    expect(section).toContain('patch_app');
    expect(section).toMatch(/do not call render_app/i);
  });
});
