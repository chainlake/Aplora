/**
 * UI-016: the assistant-ui fork exemption (DESIGN §2.4) is directory-scoped;
 * every directly-importing file must carry the header note.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const SITES = [
  '../../../features/ai-agent/aui/thread-list.tsx',
  '../../../features/ai-agent/components/ai-agent-view.tsx',
  './attachment.aui.tsx',
  './tool-fallback.aui.tsx',
  './sources.aui.tsx',
  './thread.aui.tsx',
  './markdown-text.tsx'
];
const NOTE = 'Icon exception: assistant-ui fork, see DESIGN §2.4';

describe('UI-016 aui lucide imports carry the exemption note', () => {
  for (const site of SITES) {
    it(site, () => {
      const head = readFileSync(join(HERE, site), 'utf8').split('\n').slice(0, 15).join('\n');
      assert.match(
        head,
        new RegExp(NOTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        `UI-016: ${site} missing header note`
      );
    });
  }
});
