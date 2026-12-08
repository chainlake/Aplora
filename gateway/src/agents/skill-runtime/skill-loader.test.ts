import { describe, expect, test } from 'bun:test';

import { loadSkillInstructions, normalizeResourcePath, readSkillResource } from './skill-loader';
import { __resetSkillRegistryForTests } from './skill-registry';

describe('skill-loader', () => {
  test('loads SKILL.md by registry name with resource list', () => {
    __resetSkillRegistryForTests();
    const loaded = loadSkillInstructions('data-analysis');
    expect(loaded.name).toBe('data-analysis');
    expect(loaded.body).toContain('# Data Analysis');
    expect(loaded.body.length).toBeGreaterThan(200);
    const viz = loadSkillInstructions('data-visualization');
    expect(viz.resources).toContain('references/chart-selection.md');
    expect(viz.resources).toContain('references/echarts-guidelines.md');
  });

  test('unknown skill and illegal id are errors, not paths', () => {
    expect(() => loadSkillInstructions('nope')).toThrow(/Unknown skill/);
    expect(() => loadSkillInstructions('../escape')).toThrow(/invalid skill name/);
    expect(() => loadSkillInstructions('')).toThrow();
  });

  test('reads allowed reference files', () => {
    const res = readSkillResource('data-visualization', 'references/guide.md'.replace('guide.md', 'chart-selection.md'));
    expect(res.content).toContain('chart_type');
    expect(res.truncated).toBe(false);
    const dsl = readSkillResource('dashboard-design', 'references/dashboard-dsl.md');
    expect(dsl.content).toContain('render_dashboard');
  });

  test('blocks traversal, absolute paths, and non-allowlisted dirs', () => {
    expect(() => readSkillResource('data-analysis', '../other/SKILL.md')).toThrow();
    expect(() => readSkillResource('data-analysis', '/etc/passwd')).toThrow(/relative/);
    expect(() => readSkillResource('data-analysis', 'SKILL.md')).toThrow(/must live/);
    expect(() => readSkillResource('data-analysis', 'references/../../x')).toThrow();
    expect(() => readSkillResource('data-analysis', 'other/a.md')).toThrow(/must live/);
  });

  test('missing resource is an error', () => {
    expect(() => readSkillResource('data-analysis', 'references/missing.md')).toThrow(/Unknown resource/);
  });

  test('normalizeResourcePath accepts only references/scripts/assets', () => {
    expect(normalizeResourcePath('references/a.md')).toBe('references/a.md');
    expect(normalizeResourcePath('scripts/run.py')).toBe('scripts/run.py');
    expect(normalizeResourcePath('assets/tpl.json')).toBe('assets/tpl.json');
    expect(() => normalizeResourcePath('other/a.md')).toThrow(/must live/);
    expect(() => normalizeResourcePath('.hidden/a.md')).toThrow();
  });

  test('all seven built-ins load', () => {
    for (const name of [
      'data-analysis',
      'data-engineering',
      'data-quality',
      'data-visualization',
      'semantic-modeling',
      'dashboard-design',
      'web-scraping',
    ]) {
      expect(() => loadSkillInstructions(name)).not.toThrow();
    }
  });
});
