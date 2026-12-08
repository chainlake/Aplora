/**
 * Side-by-side focus variant comparison. Captures 3 focus shadow
 * candidates (blur / spread / opacity) for the new focus style so the
 * winning parameters can be picked visually. One-off, not part of the
 * standing e2e suite.
 */

import { test } from '@playwright/test';

const URL = 'http://127.0.0.1:5173/focus-variants.html';
const OUT_DIR = 'e2e/screenshots';

test('focus variants: light + dark, all 3 candidates', async ({ page }) => {
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(URL);
    // Override the page's :root tokens for the dark variant.
    await page.evaluate((t) => {
      const root = document.documentElement;
      if (t === 'dark') {
        root.style.setProperty('--background', 'oklch(0.2679 0.0036 95)');
        root.style.setProperty('--foreground', 'oklch(0.8074 0.01 95)');
        root.style.setProperty('--border', 'oklch(0.3618 0.01 95)');
        root.style.setProperty('--input', 'oklch(0.4336 0.008 95)');
        root.dataset.theme = 'chainlake';
        root.classList.add('dark');
      } else {
        root.style.removeProperty('--background');
        root.style.removeProperty('--foreground');
        root.style.removeProperty('--border');
        root.style.removeProperty('--input');
        root.classList.remove('dark');
      }
    }, theme);

    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT_DIR}/variants-${theme}.png` });
    console.log(`[shot] variants-${theme}.png`);
  }
});
