import { chromium } from 'playwright';

const shots = [
  ['overlays-dropdown-menu--nested-submenu', 'sb-dropdown', true],
  ['overlays-dialog--delete-l-2-named-resource', 'sb-dialog-l2', false],
  ['data-display-data-table--populated', 'sb-table', false],
  ['data-display-data-table--error-state-full', 'sb-error', false],
  ['actions-button--destructive', 'sb-button', false]
];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message.slice(0, 150)));
for (const theme of ['light', 'dark']) {
  for (const [id, name, clickTrigger] of shots) {
    await page.goto(`http://127.0.0.1:6007/iframe.html?id=${id}&globals=theme:${theme}`, {
      waitUntil: 'domcontentloaded'
    });
    await page.waitForTimeout(2500);
    if (clickTrigger) {
      await page.getByRole('button', { name: 'Settings' }).click();
      await page.waitForTimeout(800);
    }
    await page.screenshot({ path: `/tmp/opencode/${name}-${theme}.png` });
  }
}
console.log('ERRORS:', JSON.stringify(errors.slice(0, 8)));
await browser.close();
