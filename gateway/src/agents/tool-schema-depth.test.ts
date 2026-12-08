import { describe, expect, test } from 'bun:test';
import { createAgentTools } from './tools';
import type { Env, Identity } from '../types';

/**
 * Upstream guardrail: providers with a JSON-schema nesting cap (10 levels
 * on the Responses API) reject the whole turn when ANY bound tool exceeds
 * it — even tools the model never calls. Historically the dashboard tools
 * carried the full v1 DSL object (depth 20+) and 400'd every request for
 * Responses-shaped models, so deep inputs travel as JSON strings now
 * (dslJson / opsJson) with server-side validation unchanged.
 *
 * The cap here (8, counting every object/array level including `properties`
 * wrappers) leaves headroom below the upstream limit of 10. If this test
 * fails, flatten the new tool's input (fewer nested objects/arrays, or a
 * JSON-string parameter) instead of raising the cap.
 */
function makeIdentity(): Identity {
  return {
    sub: 'u-probe',
    orgId: 'org-probe',
    organizationId: 'org-probe',
    organizationRole: 'org:member',
    organizations: [{ id: 'org-probe', role: 'org:member' }],
    platformRole: 'user',
    exp: 4_102_444_800
  };
}

/** Nesting depth: every object/array level counts, including `properties` wrappers. */
export function schemaDepth(node: unknown): number {
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) {
    return node.length === 0 ? 1 : 1 + Math.max(...node.map(schemaDepth));
  }
  const record = node as Record<string, unknown>;
  const children: unknown[] = [];
  for (const key of [
    'properties',
    'items',
    'additionalProperties',
    'contains',
    'if',
    'then',
    'else',
    'not',
    'allOf',
    'anyOf',
    'oneOf',
    'prefixItems',
    'definitions',
    '$defs'
  ]) {
    const value = record[key];
    if (value !== undefined) children.push(value);
  }
  if (record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)) {
    children.push(...Object.values(record.properties as Record<string, unknown>));
  }
  if (children.length === 0) return 1;
  return 1 + Math.max(...children.map(schemaDepth));
}

const MAX_TOOL_SCHEMA_DEPTH = 8;

describe('tool input schema depth (upstream nesting cap)', () => {
  test('every bound tool stays within the depth budget', () => {
    const env = {} as Env;
    const tools = createAgentTools(
      env,
      makeIdentity(),
      { onToolStart() {}, onToolComplete() {} },
      { sessionId: 'depth-probe' }
    );
    expect(tools.length).toBeGreaterThan(0);
    const over: Array<{ name: string; depth: number }> = [];
    for (const tool of tools) {
      const jsonSchema = (tool as unknown as { ai?: { inputSchema?: { jsonSchema?: unknown } } }).ai
        ?.inputSchema?.jsonSchema;
      const depth = schemaDepth(jsonSchema);
      if (depth > MAX_TOOL_SCHEMA_DEPTH) over.push({ name: tool.name, depth });
    }
    expect(over).toEqual([]);
  });
});
