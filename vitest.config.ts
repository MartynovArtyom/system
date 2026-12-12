import { defineConfig } from 'vitest/config';

// Модульные тесты. Приёмочные (tests/acceptance) идут через Playwright: pnpm test:acceptance.
export default defineConfig({
  test: {
    include: ['apps/**/src/**/*.test.ts', 'packages/**/src/**/*.test.ts'],
    environment: 'node',
  },
});
