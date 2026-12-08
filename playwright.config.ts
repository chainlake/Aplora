import { defineConfig, devices } from '@playwright/test';
import * as dotenv from 'dotenv';
import * as fs from 'node:fs';
import * as path from 'node:path';

dotenv.config();

/** E2E target. Local default keeps `npm run dev` (port 5173); CI/preview
 *  override with the deployed Pages URL. */
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:5173';

/** Optional real-login state written by `e2e/auth.setup.ts` when
 *  E2E_TEST_EMAIL/E2E_TEST_PASSWORD are set. Absent (local dev, no test
 *  account) → specs fall back to the OIDC stub
 *  (`e2e/helpers/zitadel-auth.ts`); nothing fails on a missing file. */
const STATE_PATH = 'e2e/.auth/state.json';
const storageState = fs.existsSync(path.resolve(__dirname, STATE_PATH)) ? STATE_PATH : undefined;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL,
    ...(storageState ? { storageState } : {}),
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure'
  },
  projects: [
    {
      name: 'setup',
      testMatch: /auth\.setup\.ts/
    },
    {
      name: 'chromium-1280',
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } }
    },
    {
      name: 'chromium-768',
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 768, height: 1024 } }
    },
    {
      name: 'chromium-390',
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } }
    }
  ],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      http_proxy: '',
      https_proxy: ''
    }
  }
});
