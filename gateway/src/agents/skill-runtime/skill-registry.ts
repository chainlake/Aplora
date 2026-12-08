/**
 * Skill registry: discovery over the embedded bundle
 * (src/agents/skill-runtime/skills.generated.ts).
 *
 * Discovery loads metadata only (~100 tokens/skill). Bodies are served on
 * activation via the loader, never here. The bundle is checked in and
 * regenerated with `bun run scripts/generate-skills.ts`; there is no
 * filesystem access at request time, so this works in any runtime.
 */

import { parseSkillFile } from './skill-validator';
import { SKILL_FILES } from './skills.generated';
import type { SkillMetadata, SkillRegistrySnapshot } from './types';

let cached: SkillRegistrySnapshot | null = null;

/** Test hook: clear the process cache. */
export function __resetSkillRegistryForTests(): void {
  cached = null;
}

function skillNames(): string[] {
  const names = new Set<string>();
  for (const key of Object.keys(SKILL_FILES)) {
    const slash = key.indexOf('/');
    if (slash > 0) names.add(key.slice(0, slash));
  }
  return [...names].sort();
}

export function scanSkillBundle(): SkillRegistrySnapshot {
  const skills: SkillMetadata[] = [];
  const skipped: Array<{ dir: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const entry of skillNames()) {
    const raw = SKILL_FILES[`${entry}/SKILL.md`];
    if (raw === undefined) {
      skipped.push({ dir: entry, reason: 'missing SKILL.md' });
      continue;
    }
    try {
      const parsed = parseSkillFile(raw, `${entry}/SKILL.md`);
      if (parsed.name !== entry) {
        skipped.push({ dir: entry, reason: `name "${parsed.name}" must match directory "${entry}"` });
        continue;
      }
      if (seen.has(parsed.name)) {
        skipped.push({ dir: entry, reason: `duplicate skill name "${parsed.name}"` });
        continue;
      }
      seen.add(parsed.name);
      skills.push({
        name: parsed.name,
        description: parsed.description,
        dir: entry,
        skillFile: `${entry}/SKILL.md`,
        ...(parsed.license ? { license: parsed.license } : {}),
        ...(parsed.compatibility ? { compatibility: parsed.compatibility } : {}),
        ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
      });
    } catch (error) {
      skipped.push({ dir: entry, reason: error instanceof Error ? error.message : 'invalid SKILL.md' });
    }
  }
  return { skills, skipped };
}

/** Cached discovery snapshot (metadata only). Never throws. */
export function getSkillRegistry(): SkillRegistrySnapshot {
  if (cached) return cached;
  try {
    cached = scanSkillBundle();
  } catch {
    cached = { skills: [], skipped: [] };
  }
  return cached;
}

export function findSkill(name: string): SkillMetadata | null {
  const normalized = name.trim();
  if (!normalized) return null;
  return getSkillRegistry().skills.find((s) => s.name === normalized) ?? null;
}
