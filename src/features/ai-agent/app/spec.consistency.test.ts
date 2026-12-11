// Cross-repo consistency: console mirror vs gateway canonical.
//
// The console MUST NOT drift from `gateway/src/agents/app-spec.ts`.
// Edit the canonical file first, then update the mirror
// (`src/features/ai-agent/app/spec.ts`) to match.
//
// Behavioral comparison (accept/reject + JSON-normalized parse output) is
// version-proof across the console/gateway zod minors, following the same
// rationale as the dashboard spec-v2 consistency test.
import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { AppSpecSchema as MirrorSpec } from './spec.ts';

const gatewayRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'gateway'
);
// Skip (rather than fail) when the gateway sources cannot be loaded here
// (its imports resolve its own zod/node_modules).
const gatewayReady =
  existsSync(join(gatewayRoot, 'node_modules')) &&
  existsSync(join(gatewayRoot, 'src', 'agents', 'app-spec.ts'));

let CanonicalSpec!: typeof MirrorSpec;
if (gatewayReady) {
  const specModule = (await import(
    pathToFileURL(join(gatewayRoot, 'src', 'agents', 'app-spec.ts')).href
  )) as {
    AppSpecSchema: typeof MirrorSpec;
  };
  CanonicalSpec = specModule.AppSpecSchema;
}
const describeCanonical = gatewayReady ? describe : describe.skip;

const norm = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const validCustom = {
  kind: 'custom',
  title: 'Hello',
  source: '<html><body><h1>Hi</h1></body></html>'
};

const validChart = {
  kind: 'chart',
  title: 'Sales',
  source: '<html><body><div id="c"></div></body></html>',
  data: { snapshot: { columns: [{ name: 'm', type: 'number' }], rows: [{ m: 1 }] } }
};

const validDashboard = {
  kind: 'dashboard',
  title: 'Board',
  source: '<html><body><div id="b"></div></body></html>',
  layout: { tabs: [], cards: [] }
};

const invalidCases: Array<{ name: string; value: unknown }> = [
  { name: 'unknown kind', value: { ...validCustom, kind: 'nope' } },
  { name: 'empty source', value: { ...validCustom, source: '' } },
  { name: 'chart without snapshot', value: { kind: 'chart', title: 'C', source: '<html></html>' } },
  {
    name: 'dashboard without layout',
    value: { kind: 'dashboard', title: 'D', source: '<html></html>' }
  }
];

describeCanonical('app-spec mirror matches gateway canonical', () => {
  for (const fixture of [validCustom, validChart, validDashboard]) {
    it(`accepts ${fixture.kind}`, () => {
      const mirror = MirrorSpec.safeParse(fixture);
      const canonical = CanonicalSpec.safeParse(fixture);
      assert.equal(mirror.success, true);
      assert.equal(canonical.success, true);
      assert.deepEqual(
        norm(mirror.success ? mirror.data : null),
        norm(canonical.success ? canonical.data : null)
      );
    });
  }
  for (const { name, value } of invalidCases) {
    it(`rejects ${name}`, () => {
      assert.equal(MirrorSpec.safeParse(value).success, false);
      assert.equal(CanonicalSpec.safeParse(value).success, false);
    });
  }
});

describe('app-spec mirror self-check', () => {
  it('accepts the valid fixtures without the gateway present', () => {
    for (const fixture of [validCustom, validChart, validDashboard]) {
      assert.equal(MirrorSpec.safeParse(fixture).success, true);
    }
    for (const { value } of invalidCases) {
      assert.equal(MirrorSpec.safeParse(value).success, false);
    }
  });
});
