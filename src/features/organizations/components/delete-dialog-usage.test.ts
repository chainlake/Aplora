/**
 * UI-001 structural guard: destructive confirmations must go through the
 * shared ConfirmDeleteDialog (AGENTS.md tiers L1/L2/L3). Hand-assembled
 * AlertDialog/Dialog confirm shells drift (button style, typed confirm).
 *
 * The 7 migrated sites below must not import the AlertDialog confirm
 * primitives directly (plain `ui/dialog` form shells like the TOTP enroll
 * and team invite dialogs are legitimate and out of scope).
 * Other Dialog usages (forms, pickers) are out of scope.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const SITES = [
  '../../settings/components/sessions-card.tsx',
  '../../settings/components/connected-accounts-card.tsx',
  '../../settings/components/mfa-totp-card.tsx',
  '../../settings/components/passkey-card.tsx',
  '../../settings/sections/team-members-table.tsx',
  '../../settings/sections/organization-danger-zone-card.tsx',
  '../../settings/components/account-deletion-card.tsx'
];

describe('UI-001 no hand-rolled delete confirms', () => {
  for (const site of SITES) {
    it(`${site} uses ConfirmDeleteDialog`, () => {
      const src = readFileSync(join(HERE, site), 'utf8');
      assert.match(src, /ConfirmDeleteDialog/, 'must render the shared dialog');
      assert.doesNotMatch(
        src,
        /from '@\/components\/ui\/alert-dialog'/,
        `${site} hand-assembles a confirm shell (UI-001)`
      );
    });
  }
});
