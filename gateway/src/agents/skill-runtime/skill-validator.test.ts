import { describe, expect, test } from 'bun:test';

import { parseSkillFile, validateSkillName } from './skill-validator';

const VALID = `---
name: data-analysis
description: Analyze structured data and produce evidence-backed insights.
---

# Data Analysis

Body here.
`;

describe('skill-validator', () => {
  test('parses valid frontmatter + body', () => {
    const parsed = parseSkillFile(VALID);
    expect(parsed.name).toBe('data-analysis');
    expect(parsed.description).toContain('evidence-backed');
    expect(parsed.body).toContain('# Data Analysis');
  });

  test('rejects missing frontmatter', () => {
    expect(() => parseSkillFile('# no frontmatter')).toThrow(/frontmatter/);
  });

  test('rejects missing name/description', () => {
    expect(() => parseSkillFile(`---\ndescription: x\n---\n\nbody`)).toThrow(/name/);
    expect(() => parseSkillFile(`---\nname: x\n---\n\nbody`)).toThrow(/description/);
  });

  test('rejects invalid names', () => {
    for (const bad of ['PDF-Thing', '-lead', 'trail-', 'double--dash', 'has space', 'UPPER']) {
      expect(() => validateSkillName(bad)).toThrow(/invalid skill name/);
    }
    expect(() => validateSkillName('a'.repeat(65))).toThrow(/1-64/);
    validateSkillName('data-analysis');
  });

  test('rejects empty body', () => {
    expect(() => parseSkillFile(`---\nname: x\n---\n`)).toThrow(/body is empty/);
  });

  test('rejects overlong description', () => {
    expect(() =>
      parseSkillFile(`---\nname: x\ndescription: ${'y'.repeat(1025)}\n---\n\nbody`)
    ).toThrow(/exceeds 1024/);
  });
});
