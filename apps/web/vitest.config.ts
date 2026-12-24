import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

// Snapshot behavior is CI-safe by default: Vitest asserts inline snapshots and
// fails the run on any divergence. Never pass `--update` (or `-u`) in CI; update
// snapshots locally with `vitest -u` and commit the result. See CONTRIBUTING.md.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    // Inline snapshots are always asserted (no `update` flag configured here),
    // so snapshot divergence fails the build in CI.
    update: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test-setup.ts', 'src/**/*.d.ts'],
      thresholds: {
        lines: 90,
        functions: 90,
        branches: 90,
        statements: 90,
      },
    },
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    exclude: ['node_modules', 'dist', '.idea', '.git', '.cache', 'e2e/**'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@solarproof/stellar': path.resolve(__dirname, '../../packages/stellar/src/index.ts'),
    },
  },
})