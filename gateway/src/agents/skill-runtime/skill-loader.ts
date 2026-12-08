/**
 * Skill loader + resource loader (activation + execution phases).
 *
 * Served from the embedded bundle — no filesystem access at request time.
 *
 * Security rules (load-bearing):
 * - Skills are addressed by registry name only — never by caller paths.
 * - Resources are addressed by (skill, relative path) and must resolve to
 *   a bundled file inside that skill's directory (no `..`, no absolute
 *   paths, no backslashes, no hidden segments).
 * - Only files under references|scripts|assets (+ SKILL.md itself) exist
 *   in the bundle; anything else is unreachable by construction.
 * - Bodies and resources are size-capped; oversize reads truncate with an
 *   explicit flag rather than failing the turn.
 * - `allowed-tools` frontmatter (when present) is informational only — it
 *   is never enforced as authorization and never grants tool access.
 */

import { parseSkillFile, validateSkillName } from './skill-validator';
import { findSkill } from './skill-registry';
import { SKILL_FILES } from './skills.generated';
import {
  SKILL_MD_MAX_BYTES,
  SKILL_MAX_RESOURCES_LISTED,
  SKILL_RESOURCE_DIRS,
  SKILL_RESOURCE_MAX_BYTES,
  type SkillInstructions,
  type SkillResourceContent,
} from './types';

function utf8Length(text: string): number {
  return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length;
}

function capped(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8Length(text) <= maxBytes) return { text, truncated: false };
  // Truncate on the string (UTF-16) side, then trim a trailing lone surrogate.
  let cut = text.slice(0, maxBytes);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

function listResourceFiles(skillDir: string): string[] {
  const prefix = `${skillDir}/`;
  const out: string[] = [];
  for (const key of Object.keys(SKILL_FILES).sort()) {
    if (!key.startsWith(prefix)) continue;
    const rel = key.slice(prefix.length);
    if (rel === 'SKILL.md' || rel.startsWith('.')) continue;
    const top = rel.split('/')[0] ?? '';
    if (!(SKILL_RESOURCE_DIRS as readonly string[]).includes(top)) continue;
    if (rel.split('/').some((segment) => !segment || segment.startsWith('.'))) continue;
    out.push(rel);
  }
  return out.slice(0, SKILL_MAX_RESOURCES_LISTED);
}

/** Load the full SKILL.md for one registered skill (activation). */
export function loadSkillInstructions(skillName: string): SkillInstructions {
  const name = skillName.trim();
  validateSkillName(name, 'load_skill');
  const meta = findSkill(name);
  if (!meta) throw new Error(`Unknown skill "${name}". Call list_skills to see available skills.`);
  const raw = SKILL_FILES[`${name}/SKILL.md`];
  if (raw === undefined) throw new Error(`Unknown skill "${name}". Call list_skills to see available skills.`);
  const { text, truncated } = capped(raw, SKILL_MD_MAX_BYTES);
  const parsed = parseSkillFile(text, `${name}/SKILL.md`);
  const resources = listResourceFiles(name);
  const body = truncated ? `${parsed.body}\n\n…[truncated: SKILL.md exceeds ${SKILL_MD_MAX_BYTES} bytes]` : parsed.body;
  return { ...meta, body, resources };
}

/**
 * Normalize a caller-supplied relative resource path. Throws on any
 * traversal / absolute / empty / hidden / allowlist-violating input.
 */
export function normalizeResourcePath(input: string): string {
  const raw = input.trim().replace(/\\/g, '/');
  if (!raw) throw new Error('resource path is required.');
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) {
    throw new Error(`resource path must be relative, got "${input.slice(0, 80)}".`);
  }
  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    throw new Error(`resource path is not allowed: "${input.slice(0, 80)}".`);
  }
  if (segments.includes('..')) throw new Error(`resource path escapes the skill directory: "${input.slice(0, 80)}".`);
  const top = segments[0] ?? '';
  if (!(SKILL_RESOURCE_DIRS as readonly string[]).includes(top)) {
    throw new Error(`resource must live under ${SKILL_RESOURCE_DIRS.join('/, ')} — got "${input.slice(0, 80)}".`);
  }
  if (!/^[A-Za-z0-9._\-\/]+$/.test(raw)) {
    throw new Error(`resource path contains unsupported characters: "${input.slice(0, 80)}".`);
  }
  return segments.join('/');
}

/** Read one resource file inside a registered skill (execution). */
export function readSkillResource(skillName: string, resourcePath: string): SkillResourceContent {
  const name = skillName.trim();
  validateSkillName(name, 'read_skill_resource');
  const meta = findSkill(name);
  if (!meta) throw new Error(`Unknown skill "${name}". Call list_skills to see available skills.`);
  const rel = normalizeResourcePath(resourcePath);
  const raw = SKILL_FILES[`${name}/${rel}`];
  if (raw === undefined) throw new Error(`Unknown resource "${rel}" in skill "${name}".`);
  const { text, truncated } = capped(raw, SKILL_RESOURCE_MAX_BYTES);
  return { skill: name, path: rel, content: text, truncated };
}
