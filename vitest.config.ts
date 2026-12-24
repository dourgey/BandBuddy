import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve('packages/shared/src') } },
  test: {
    environment: 'node',
    // Cold file and database checks can take over 5 s on hosted Windows runners.
    // Give them time to finish before the fixture directories are removed.
    ...(process.platform === 'win32' && process.env.CI ? { testTimeout: 30_000 } : {}),
    include: ['tests/**/*.test.{ts,tsx}'],
    coverage: { reporter: ['text', 'html'] }
  }
})
