import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { __resetSkillRegistryForTests, scanSkillBundle } from './skill-registry';
import { SKILL_FILES } from './skills.generated';

describe('skill-registry', () => {
  test('discovers the seven built-ins with metadata only', () => {
    __resetSkillRegistryForTests();
    const snap = scanSkillBundle();
    expect(snap.skills.map((s) => s.name).sort()).toEqual(
      ['dashboard-design', 'data-analysis', 'data-engineering', 'data-quality', 'data-visualization', 'semantic-modeling', 'web-scraping'].sort()
    );
    expect(snap.skipped).toEqual([]);
    for (const skill of snap.skills) {
      expect(skill.description.length).toBeGreaterThan(20);
      expect(skill.skillFile).toContain('SKILL.md');
    }
  });

  test('bundle matches the skills/ source of truth on disk', () => {
    const skillsDir = join(import.meta.dir, '..', '..', '..', 'skills');
    const onDisk = readdirSync(skillsDir)
      .filter((entry) => {
        try {
          return statSync(join(skillsDir, entry)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
    __resetSkillRegistryForTests();
    const snap = scanSkillBundle();
    expect(snap.skills.map((s) => s.name).sort()).toEqual(onDisk);
    for (const skill of onDisk) {
      const diskBody = readFileSync(join(skillsDir, skill, 'SKILL.md'), 'utf-8');
      expect(SKILL_FILES[`${skill}/SKILL.md`]).toBe(diskBody);
    }
  });
});
