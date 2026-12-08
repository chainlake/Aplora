/**
 * QA-2601 structural guard: the shared <Thread/> (thread.aui) mounts
 * <AssistantDashboardCard/> under every assistant message, and that card
 * calls useInlineTraceContext() which throws outside a Provider.
 *
 * Every host that renders the shared Thread MUST wrap it in
 * <InlineTraceContext.Provider/>. This test fails if a host drops it
 * (that was the dock-panel crash: blank page via the error boundary).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const HOSTS = ['ai-agent-view.tsx', 'agent-panel-conversation.tsx'];

describe('QA-2601 shared Thread hosts provide InlineTraceContext', () => {
  for (const file of HOSTS) {
    it(`${file} wraps <Thread/> in a Provider`, () => {
      const src = readFileSync(join(HERE, file), 'utf8');
      assert.match(src, /<Thread[\s>]/, 'expected a shared <Thread/> usage');
      assert.match(
        src,
        /<InlineTraceContext\.Provider/,
        `${file} renders <Thread/> without <InlineTraceContext.Provider/> (QA-2601)`
      );
    });
  }
});
