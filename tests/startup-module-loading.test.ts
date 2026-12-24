import { resolve } from 'node:path'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import { workerEntry } from '../src/main/worker-entry.js'

describe('main process startup boundary', () => {
  it('keeps application services out of the startup shell and optional dependencies out of service registration', async () => {
    // Analyze the emitted import graph in memory. Never execute Electron or
    // service constructors, and never overwrite a developer's running build.
    const result = await build({
      configFile: false, logLevel: 'error',
      resolve: { alias: { '@shared': resolve('packages/shared/src') } },
      build: {
        write: false, emptyOutDir: false, copyPublicDir: false, ssr: true, target: 'node24', minify: false,
        rollupOptions: {
          external: ['electron'],
          input: {
            index: resolve('src/main/index.ts'),
            'analysis-worker': resolve('src/main/analysis-worker.ts'),
            'database-boot-worker': resolve('src/main/database-boot-worker.ts')
          },
          output: { format: 'es', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' }
        }
      }
    })
    if (!('output' in result)) throw new Error('Expected a single main process output')
    const chunks = result.output.filter(file => file.type === 'chunk')
    const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
    const reachable = (entry: string): Set<string> => {
      const seen = new Set<string>()
      function visit(file: string): void {
        if (seen.has(file)) return
        seen.add(file)
        byName.get(file)?.imports.forEach(visit)
      }
      visit(entry)
      return seen
    }
    const shell = reachable('index.js')
    const services = chunks.find(chunk => chunk.name === 'startup-services')!
    expect(services).toBeDefined()
    expect(byName.get('index.js')?.dynamicImports).toContain(services.fileName)
    expect(shell.has(services.fileName)).toBe(false)
    expect(shell.has('electron')).toBe(true)
    for (const dependency of ['zod', 'drizzle-orm', 'qrc-decoder', 'ws', 'adm-zip', 'tar']) expect(shell.has(dependency)).toBe(false)
    const registration = reachable(services.fileName)
    for (const dependency of ['qrc-decoder', 'ws', 'adm-zip', 'tar']) expect(registration.has(dependency)).toBe(false)
    for (const worker of ['analysis-worker.js', 'database-boot-worker.js'] as const) {
      const caller = chunks.find(chunk => chunk.code.includes(`"${worker}"`))!
      expect(caller).toBeDefined()
      expect(byName.has(worker)).toBe(true)
      const root = 'file:///C:/Program%20Files/BandBuddy/resources/app.asar/out/main/'
      expect(workerEntry(worker, root + caller.fileName).href).toBe(root + worker)
    }
  }, 20_000)

  it.each(['index.js', 'chunks/services-abcd.js', 'assets/analysis-abcd.js'])('resolves both workers from %s', entry => {
    const root = 'file:///Applications/BandBuddy.app/Contents/Resources/app.asar/out/main/'
    for (const name of ['database-boot-worker.js', 'analysis-worker.js'] as const) {
      expect(workerEntry(name, root + entry).href).toBe(root + name)
    }
  })
})
