import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 30000,
  expect: {
    timeout: 5000,
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.01,
    },
  },
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Allow CI / smoke gates to filter by tag (e.g. PLAYWRIGHT_GREP=@smoke)
  grep: process.env.PLAYWRIGHT_GREP ? new RegExp(process.env.PLAYWRIGHT_GREP) : undefined,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:3000',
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