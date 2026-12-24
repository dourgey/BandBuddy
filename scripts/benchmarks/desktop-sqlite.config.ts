import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Opt-in only. The fixture takes several seconds to create on a local SSD.
export default defineConfig({
  resolve: { alias: { '@shared': resolve('packages/shared/src') } },
  test: { include: ['scripts/benchmarks/desktop-sqlite.test.ts'], environment: 'node' }
})
