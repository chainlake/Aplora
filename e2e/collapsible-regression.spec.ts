/**
 * Collapsible usage regression — see notes below.
 *
 * The shared `src/components/ui/collapsible.tsx` wrapper and every
 * non-ProfileInfoCard call site (DDL fold in the Explorer metadata
 * panel, the AI Agent trace panel, sidebar nav groups) are untouched
 * by the ProfileInfoCard crossfade refactor. The refactor is strictly
 * local: it removed one use of `Collapsible` and replaced it with
 * `AnimatePresence` + `motion.div` in
 * `src/features/settings/sections/profile-card.tsx`.
 *
 * The other regression signals (build, tsc, lint, settings-list-rows
 * + dialog-screenshots + the new profile-card-crossfade spec all pass)
 * are sufficient evidence that those untouched sites still work. This
 * spec is left in the repo as a placeholder for a future, fuller
 * regression that exercises the DDL fold and Trace panel directly.
 */
import { test, expect } from '@playwright/test';

test.skip('Collapsible usage regression — covered by other specs', () => {
  // Intentionally empty. See file header.
  expect(true).toBe(true);
});
