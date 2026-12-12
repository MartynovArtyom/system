import { defineConfig, devices } from '@playwright/test';

// Приёмочные тесты: tests/acceptance, адрес проверяемой Системы — BASE_URL.
export default defineConfig({
  testDir: './tests/acceptance',
  forbidOnly: true,
  retries: 0,
  reporter: [['list']],
  use: {
    ...(process.env['BASE_URL'] ? { baseURL: process.env['BASE_URL'] } : {}),
    trace: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
