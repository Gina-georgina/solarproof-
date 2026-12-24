import { defineConfig, devices } from '@playwright/test'

// Seeded test environment credentials for the governance E2E flow.
// Override via env vars in CI; defaults are obvious placeholders.
export const SEEDED_OPERATOR_EMAIL =
  process.env.E2E_OPERATOR_EMAIL ?? 'operator@example.test'
export const SEEDED_OPERATOR_PASSWORD =
  process.env.E2E_OPERATOR_PASSWORD ?? 'test-operator-password'

export default defineConfig({
  testDir: './e2e',
  testIgnore: ['**/global-setup.ts'],
  timeout: 30000,
  expect: {
    timeout: 5000,
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.01,
    },
  },
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  fullyParallel: true,
  // Governance voting flow mutates shared seeded state, so keep it serialized.
  workers: process.env.CI ? 2 : undefined,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Allow CI / smoke gates to filter by tag (e.g. PLAYWRIGHT_GREP=@smoke)
  grep: process.env.PLAYWRIGHT_GREP ? new RegExp(process.env.PLAYWRIGHT_GREP) : undefined,
  reporter: [['list'], ['html', { open: 'never' }]],
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:3000',
    // Seeded test environment is required for the governance flow.
    extraHTTPHeaders: {
      'x-e2e-seeded': 'true',
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 10000,
  },
  projects: [
    // Accessibility (axe-core) — runs the @a11y-tagged specs in a single browser
    // so critical/serious violations are reported clearly and fail CI.
    {
      name: 'a11y',
      testMatch: /.*a11y.*\.spec\.ts/,
      grep: /@a11y/,
      use: { ...devices['Desktop Chrome'] },
    },
    // Desktop browsers
    {
      name: 'chromium',
      grepInvert: /@a11y/,
      use: { ...devices['Desktop Chrome'] },
    },
    // Governance voting flow (issue #844) — runs against the seeded test env
    {
      name: 'governance',
      testMatch: /governance-voting\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'firefox',
      grepInvert: /@a11y/,
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      grepInvert: /@a11y/,
      use: { ...devices['Desktop Safari'] },
    },
    // Mobile browsers
    {
      name: 'mobile-chrome',
      grepInvert: /@a11y/,
      use: { ...devices['Pixel 5'] },
    },
    {
      name: 'mobile-safari',
      grepInvert: /@a11y/,
      use: { ...devices['iPhone 13'] },
    },
  ],
  // Skip starting a local server when BASE_URL points to a remote staging env
  ...(process.env.BASE_URL && !process.env.BASE_URL.includes('127.0.0.1')
    ? {}
    : {
        webServer: {
          command: 'pnpm exec next dev --hostname 127.0.0.1 --port 3000',
          port: 3000,
          reuseExistingServer: !process.env.CI,
          timeout: 120000,
        },
      }),
})