import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { RuntimeManager } from '../src/main/runtime.js'
import { runProcess, spawnSafe } from '../src/main/process.js'

vi.mock('electron', () => ({ app: { getVersion: () => '3.0.1' }, session: {} }))
vi.mock('../src/main/windows-prerequisites.js', () => ({
  detectWindowsVcRuntime: async () => ({ installed: true, version: '14.44.1.0', supported: true })
}))
vi.mock('../src/main/hardware-diagnostics.js', () => ({
  hardwareSnapshot: async () => ({ cpu: 'CPU', devices: [{ kind: 'display', name: 'GPU' }] })
}))
vi.mock('../src/main/process.js', () => ({
  runProcess: vi.fn(async () => ({ code: 0 })),
  spawnSafe: vi.fn(() => ({ stdout: new PassThrough(), stderr: new PassThrough() })),
  processFailure: vi.fn()
}))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

it('uses the current GPU for the first health probe and invalidates the cache on a driver change', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  const settings = { runtimeRoot: '/runtime', modelRoot: '/models', preferredDevice: 'auto', network: { proxyMode: 'none' } }
  const manager = new RuntimeManager(
    { cacheRoot: '/cache', packagedResource: () => process.execPath } as never,
    { getSettings: () => settings } as never, { warn: vi.fn() } as never
  )
  vi.spyOn(manager, 'pythonExecutable').mockReturnValue(process.execPath)
  const fingerprints: string[] = []
  let driver = '1.0'
  const run = vi.mocked(runProcess).mockImplementation(async (_file, args, options) => {
    if (args.includes('probe')) {
      fingerprints.push(options!.env!.BANDBUDDY_HEALTH_FINGERPRINT!)
      options!.onStdoutLine!(JSON.stringify({ type: 'result', modelReady: true, dependenciesReady: true,
        selfTest: { ran: true, ok: true }, cudaAvailable: true }))
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: `GPU, ${driver}, 8192`, stderr: '' }
  })
  try {
    await manager.detect()
    await manager.detect()
    driver = '2.0'
    await manager.detect()
    expect(fingerprints).toHaveLength(3)
    expect(fingerprints[0]).toBeTruthy()
    expect(fingerprints[0]).toBe(fingerprints[1])
    expect(fingerprints[2]).not.toBe(fingerprints[1])
  } finally {
    run.mockReset()
    await manager.shutdown()
  }
})

it('prevents both probe and separation workers from creating caches inside a signed app', async () => {
  vi.stubEnv('PYTHONDONTWRITEBYTECODE', '0')
  const settings = { runtimeRoot: '/tmp/bb-runtime', modelRoot: '/tmp/bb-models', preferredDevice: 'cpu', network: { proxyMode: 'none' } }
  const manager = new RuntimeManager(
    { cacheRoot: '/tmp/bb-cache', packagedResource: () => '/nonexistent/bb-resource' } as never,
    { getSettings: () => settings } as never,
    { info: vi.fn() } as never
  )
  vi.spyOn(manager, 'pythonExecutable').mockReturnValue(process.execPath)
  await manager.runWorker(['probe'])
  expect(vi.mocked(runProcess).mock.calls.at(-1)?.[2]?.env?.PYTHONDONTWRITEBYTECODE).toBe('1')
  manager.spawnWorker(['separate'], new AbortController().signal, vi.fn())
  expect(vi.mocked(spawnSafe).mock.calls.at(-1)?.[2]?.env?.PYTHONDONTWRITEBYTECODE).toBe('1')
})
