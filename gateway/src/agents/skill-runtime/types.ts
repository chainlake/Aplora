/**
 * Agent Skills runtime types (SemaQuery Gateway).
 *
 * Follows https://agentskills.io/specification (Discovery -> Activation -> Execution).
 * Skills are built-in, Git-managed static files under `<gateway-root>/skills/`.
 * This module never executes data work — it only discovers/loads knowledge
 * that tells the agent HOW to use the existing tools.
 */

export interface SkillMetadata {
  /** Directory name, also the skill id (e.g. `data-analysis`). */
  name: string;
  /** One-line task trigger, shown at discovery time (~100 tokens total per skill). */
  description: string;
  /** Skill directory absolute path (server-side only, never sent to the model). */
  dir: string;
  /** Absolute path of SKILL.md (server-side only). */
  skillFile: string;
  /** Optional spec fields, carried for display only — never authorization. */
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
}

export interface SkillInstructions extends SkillMetadata {
  /** Full SKILL.md body markdown (without frontmatter). */
  body: string;
  /** Top-level resource files available for on-demand loading (relative paths). */
  resources: string[];
}

export interface SkillResourceContent {
  skill: string;
  /** Normalized relative path as requested (e.g. `references/echarts-guidelines.md`). */
  path: string;
  content: string;
  truncated: boolean;
}

export interface SkillRegistrySnapshot {
  skills: SkillMetadata[];
  /** Names skipped at scan time (invalid dir / bad frontmatter / dupes). */
  skipped: Array<{ dir: string; reason: string }>;
}

export const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;
export const SKILL_COMPATIBILITY_MAX = 500;

/** Server-side caps (token/cost control). */
export const SKILL_MD_MAX_BYTES = 64 * 1024;
export const SKILL_RESOURCE_MAX_BYTES = 64 * 1024;
export const SKILL_MAX_RESOURCES_LISTED = 50;

/** Allowed resource locations inside a skill dir (progressive disclosure). */
export const SKILL_RESOURCE_DIRS = ['references', 'scripts', 'assets'] as const;
