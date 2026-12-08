/**
 * Skill tools bound into the agent loop (AI SDK-native).
 *
 * - list_skills: metadata only (name + description).
 * - load_skill: full SKILL.md + available reference list.
 * - read_skill_resource: one capped file under references|scripts|assets.
 *
 * All three are `navigation` (cheap discovery) so specialist lookups never
 * eat the substantive data-query budget. Results are plain JSON tool
 * results, so they enter `history` and participate in subsequent model
 * calls exactly like any other tool — multi-step ReAct handles
 * load-then-use with no extra plumbing.
 *
 * This module imports AgentTool as type-only plus audit helpers by value;
 * it never imports ./tools by value, so there is no runtime cycle.
 */

import { tool as aiTool, zodSchema } from 'ai';
import { z } from 'zod';
import { createToolCall, finishToolCall } from '../../assets';
import type { Env, Identity } from '../../types';
import type { AgentTool, AgentToolObserver } from '../tools';
import { getSkillRegistry } from './skill-registry';
import { loadSkillInstructions, readSkillResource } from './skill-loader';

export const LIST_SKILLS_DESCRIPTION =
  'List available Agent Skills (name + when-to-use only). Call this — or read the "Available skills" system-prompt section — to discover specialist workflows, then call load_skill for each skill the current task needs. Loads nothing heavy; full instructions come only from load_skill.';

export const LOAD_SKILL_DESCRIPTION =
  'Load one Agent Skill by its exact name (from list_skills or the system prompt). Returns the full SKILL.md workflow plus its available reference files. Call this BEFORE doing specialist work the skill covers (analysis, cleaning, quality checks, visualization, semantic modeling, dashboard design, scraping). Load each skill at most once per task; combine several skills when the task spans them. Skills never grant new tools or permissions — keep using your bound tools.';

export const READ_SKILL_RESOURCE_DESCRIPTION =
  'Read one focused reference file inside an already-loaded skill (relative path from its SKILL.md, e.g. references/echarts-guidelines.md). Use only when the SKILL.md tells you to consult that reference for the current task. Never pass absolute paths or parent (..) segments; only files under references/, scripts/, assets/ are readable.';

const noArgs = z.object({}).strict();
const loadSkillSchema = z.object({ skill: z.string().min(1).max(64) }).strict();
const readResourceSchema = z
  .object({ skill: z.string().min(1).max(64), path: z.string().min(1).max(200) })
  .strict();

function audited(
  env: Env,
  ctx: Identity,
  observer: AgentToolObserver,
  audit: { sessionId: string },
  name: string,
  run: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
): (args: Record<string, unknown>) => Promise<Record<string, unknown>> {
  return async (args) => {
    observer.onToolStart({ name, args });
    const call = await createToolCall(env, ctx, { sessionId: audit.sessionId, name, args });
    try {
      const result = await run(args);
      await finishToolCall(env, { id: call.id, startedAt: call.startedAt, result });
      observer.onToolComplete({ name, result });
      return result;
    } catch (error) {
      const result = { error: error instanceof Error ? error.message : 'Skill tool failed.' };
      await finishToolCall(env, { id: call.id, startedAt: call.startedAt, result });
      observer.onToolComplete({ name, result });
      return result;
    }
  };
}

export function buildSkillTools(
  env: Env,
  ctx: Identity,
  observer: AgentToolObserver,
  audit: { sessionId: string; dashboardId?: string }
): AgentTool[] {
  const session = { sessionId: audit.sessionId };
  const listSkills: AgentTool = {
    name: 'list_skills',
    description: LIST_SKILLS_DESCRIPTION,
    category: 'navigation',
    schema: noArgs,
    execute: audited(env, ctx, observer, session, 'list_skills', async () => {
      const { skills } = getSkillRegistry();
      return {
        skills: skills.map((s) => ({ name: s.name, description: s.description })),
        count: skills.length,
      };
    }),
    ai: aiTool({ description: LIST_SKILLS_DESCRIPTION, inputSchema: zodSchema(noArgs) }),
  };
  const loadSkill: AgentTool = {
    name: 'load_skill',
    description: LOAD_SKILL_DESCRIPTION,
    category: 'navigation',
    schema: loadSkillSchema,
    execute: audited(env, ctx, observer, session, 'load_skill', async (args) => {
      const skill = typeof args.skill === 'string' ? args.skill : '';
      try {
        const loaded = loadSkillInstructions(skill);
        return {
          skill: loaded.name,
          description: loaded.description,
          instructions: loaded.body,
          resources: loaded.resources,
        };
      } catch (error) {
        return { error: error instanceof Error ? error.message : 'Skill load failed.' };
      }
    }),
    ai: aiTool({ description: LOAD_SKILL_DESCRIPTION, inputSchema: zodSchema(loadSkillSchema) }),
  };
  const readResource: AgentTool = {
    name: 'read_skill_resource',
    description: READ_SKILL_RESOURCE_DESCRIPTION,
    category: 'navigation',
    schema: readResourceSchema,
    execute: audited(env, ctx, observer, session, 'read_skill_resource', async (args) => {
      const skill = typeof args.skill === 'string' ? args.skill : '';
      const path = typeof args.path === 'string' ? args.path : '';
      try {
        const res = readSkillResource(skill, path);
        return {
          skill: res.skill,
          path: res.path,
          content: res.content,
          ...(res.truncated ? { truncated: true as const } : {}),
        };
      } catch (error) {
        return { error: error instanceof Error ? error.message : 'Resource read failed.' };
      }
    }),
    ai: aiTool({ description: READ_SKILL_RESOURCE_DESCRIPTION, inputSchema: zodSchema(readResourceSchema) }),
  };
  return [listSkills, loadSkill, readResource];
}
