import { defineConfig } from '@playwright/test';

/** E2E testy spouští produkční build (`node server/dist/index.js`) v dočasných adresářích. */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    headless: true,
    viewport: { width: 1600, height: 900 },
    screenshot: 'only-on-failure',
  },
  outputDir: 'test-results',
});
