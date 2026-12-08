import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

/** Zátěžové testy (`npm run test:stress`) – proti produkčnímu buildu, sériově, s dlouhými limity. */
export default defineConfig({
  resolve: {
    alias: {
      '@wsls/shared': fileURLToPath(new URL('./shared/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['tests/stress/**/*.test.ts'],
    environment: 'node',
    testTimeout: 300_000,
    hookTimeout: 60_000,
    // naměřené hodnoty (RSS, časy) se vypisují i u úspěšných testů
    silent: false,
    fileParallelism: false,
  },
});
