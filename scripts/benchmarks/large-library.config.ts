import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Opt-in only. This benchmark never scans media or the user's database.
export default defineConfig({
  resolve: { alias: { '@shared': resolve('packages/shared/src') } },
  test: { include: ['scripts/benchmarks/large-library.test.ts'], environment: 'node' }
})
