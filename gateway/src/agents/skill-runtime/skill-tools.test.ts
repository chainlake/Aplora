import { describe, expect, test } from 'bun:test';

import type { Env, Identity } from '../../types';
import type { AgentToolObserver } from '../tools';
import { getSkillRegistry } from './skill-registry';
import { buildSkillDiscoverySection, buildSkillPromptSection } from './skill-prompt';
import { buildSkillTools } from './skill-tools';

function stubEnv(): Env {
  const rows: Array<Record<string, unknown>> = [];
  void rows;
  return {
    DB: {
      prepare: () => ({
        bind: (..._args: unknown[]) => ({
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => ({ meta: { changes: 0 } }),
        }),
      }),
      batch: async () => [],
    },
  } as unknown as Env;
}

const ctx: Identity = {
  sub: 'u-test',
  orgId: 'org-1',
  platformRole: 'user',
  exp: Math.floor(Date.now() / 1000) + 60,
};
const observer: AgentToolObserver = { onToolStart() {}, onToolComplete() {} };

describe('skill-tools (AI SDK integration)', () => {
  test('registry exposes seven built-ins with trigger descriptions', () => {
    const { skills } = getSkillRegistry();
    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual(
      ['dashboard-design', 'data-analysis', 'data-engineering', 'data-quality', 'data-visualization', 'semantic-modeling', 'web-scraping'].sort()
    );
    for (const skill of skills) expect(skill.description.length).toBeGreaterThan(20);
  });

  test('discovery section is metadata-only (no bodies)', () => {
    const section = buildSkillDiscoverySection();
    expect(section).toContain('## Available skills');
    expect(section).toContain('data-analysis');
    expect(section).not.toContain('# Data Analysis');
    const full = buildSkillPromptSection();
    expect(full).toContain('## Agent Skills');
    expect(full).toContain('load_skill');
  });

  test('list_skills returns name+description only', async () => {
    const [list] = buildSkillTools(stubEnv(), ctx, observer, { sessionId: 's-1' });
    const result = (await list!.execute({})) as { skills: Array<{ name: string; description: string }>; count: number };
    expect(result.count).toBe(7);
    expect(result.skills[0]).toHaveProperty('name');
    expect(result.skills[0]).toHaveProperty('description');
    expect(result.skills[0]).not.toHaveProperty('instructions');
  });

  test('load_skill activates one skill; repeat loads are idempotent', async () => {
    const tools = buildSkillTools(stubEnv(), ctx, observer, { sessionId: 's-1' });
    const load = tools.find((t) => t.name === 'load_skill')!;
    const first = (await load.execute({ skill: 'data-visualization' })) as { instructions: string; resources: string[] };
    expect(first.instructions).toContain('render_dashboard');
    expect(first.resources).toContain('references/chart-selection.md');
    const second = (await load.execute({ skill: 'data-visualization' })) as { instructions: string };
    expect(second.instructions).toBe(first.instructions);
  });

  test('load_skill on unknown skill returns error object (never throws)', async () => {
    const tools = buildSkillTools(stubEnv(), ctx, observer, { sessionId: 's-1' });
    const load = tools.find((t) => t.name === 'load_skill')!;
    const result = (await load.execute({ skill: 'nope' })) as { error?: string };
    expect(result.error).toMatch(/Unknown skill/);
  });

  test('read_skill_resource serves references on demand and blocks escape', async () => {
    const tools = buildSkillTools(stubEnv(), ctx, observer, { sessionId: 's-1' });
    const read = tools.find((t) => t.name === 'read_skill_resource')!;
    const ok = (await read.execute({ skill: 'data-visualization', path: 'references/chart-selection.md' })) as {
      content: string;
    };
    expect(ok.content).toContain('chart_type');
    const blocked = (await read.execute({ skill: 'data-visualization', path: '../SKILL.md' })) as { error?: string };
    expect(blocked.error).toBeTruthy();
  });

  test('multiple skills compose in one task (sequential loads)', async () => {
    const tools = buildSkillTools(stubEnv(), ctx, observer, { sessionId: 's-1' });
    const load = tools.find((t) => t.name === 'load_skill')!;
    const history: string[] = [];
    for (const name of ['data-analysis', 'semantic-modeling', 'data-visualization', 'dashboard-design']) {
      const res = (await load.execute({ skill: name })) as { instructions: string };
      history.push(JSON.stringify(res));
    }
    expect(history).toHaveLength(4);
    expect(history.join(' ')).toContain('slayer_query');
    expect(history.join(' ')).toContain('render_dashboard');
  });

  test('skill tools are navigation-category with AI SDK bindings', () => {
    for (const tool of buildSkillTools(stubEnv(), ctx, observer, { sessionId: 's-1' })) {
      expect(tool.category).toBe('navigation');
      expect(tool.ai).toBeTruthy();
    }
  });
});
