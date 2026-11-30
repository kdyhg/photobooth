import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/browser',
  timeout: 60000,
  expect: { timeout: 10000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: 'http://localhost:3210', viewport: { width: 1180, height: 820 }, hasTouch: true, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }, { name: 'webkit', use: { browserName: 'webkit' } }],
  webServer: { command: 'node server/index.js', url: 'http://localhost:3210/healthz', reuseExistingServer: false, env: { PORT: '3210', HOST: '127.0.0.1', DATA_DIR: './.test-data', BOOTH_PIN: 'automated-test-pin', PUBLIC_URL: '', PHOTO_TTL_HOURS: '24', TRUST_PROXY: '0' }, timeout: 20000 }
});
