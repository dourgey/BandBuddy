import { existsSync } from 'node:fs'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ARSENAL_CHANNEL, createEffectModule, defaultEffectChain } from '@shared/arsenal.js'
import { IPC } from '@shared/channels.js'
import { ArsenalService } from '../src/main/arsenal.js'
import { AudioHostClient } from '../src/main/audio-host.js'
import { registerIpc } from '../src/main/ipc.js'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, params: unknown) => Promise<unknown>>())
vi.mock('electron', () => ({
  ipcMain: { handle: (key: string, handler: never) => handlers.set(key, handler), on: vi.fn() },
  app: { isPackaged: false }, dialog: {}, shell: {}
}))
// This test has no hardware path, even if device preferences are present locally.
vi.mock('../src/main/process.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/main/process.js')>()
  return { ...actual, spawnSafe(file: string) {
    if (path.basename(file) !== 'bandbuddy-audio-host.exe') throw new Error('Unexpected subprocess')
    return actual.spawnSafe(file, ['--simulate'])
  } }
})

const executable = path.resolve('resources/audio-host/win32-x64/bandbuddy-audio-host.exe')
it.skipIf(process.platform !== 'win32' || !existsSync(executable))('passes dry and processed input to the simulated output through IPC during realtime playback', async () => {
  const paths = { dataRoot: '.', audioHostExecutable: () => executable } as never
  const logger = { capture: vi.fn(), error: vi.fn(), warn: vi.fn() }
  const host = new AudioHostClient(paths, logger as never)
  const recording = {
    isActive: () => false, startTest: vi.fn(),
    arsenalDeviceConfiguration: async () => ({
      backend: 'wasapi-shared', inputDeviceId: 'wasapi-shared:0', outputDeviceId: 'wasapi-shared:0',
      inputChannels: [0], sampleRate: 48000, bufferFrames: 256, outputEndpointId: 'headphones'
    })
  }
  const route = { source: 'cable', output: 'headphones' }
  const arsenal = new ArsenalService(paths, {} as never, {} as never, host, recording as never,
    vi.fn(), vi.fn(), () => false, () => route)
  const sender = { mainFrame: { url: 'app://bandbuddy/index.html' } }
  const event = { sender, senderFrame: sender.mainFrame }
  registerIpc({
    getWindow: () => ({ webContents: sender }), isTrustedUrl: (url: string) => url === sender.mainFrame.url,
    arsenal, recording, logger, realtimeSeparation: { active: true }, windowControlsRegistered: true
  } as never)
  const chain = { ...defaultEffectChain(), modules: [createEffectModule('drive')] }
  const monitor = (mode: string, trackId?: string) => handlers.get(ARSENAL_CHANNEL)!(event, { op: 'monitor', mode, chain, trackId })
  const start = vi.spyOn(host, 'startTest')
  const peaks: number[] = []
  host.onEvent(event => { if (event.event === 'meter') peaks.push(event.data.outputPeak ?? 0) })
  try {
    await expect(handlers.get(IPC.recordingStartTest)!(event, undefined)).rejects.toThrow('实时分轨')
    expect(recording.startTest).not.toHaveBeenCalled()
    await expect(monitor('dry', 'track')).rejects.toThrow('实时分轨')
    for (const mode of ['dry', 'wet']) {
      await expect(monitor(mode)).resolves.toMatchObject({ active: true, mode })
      arsenal.assertRealtimeCompatible(route)
      const offset = peaks.length
      await vi.waitFor(() => expect(peaks.slice(offset + 2).some(value => value > 0.001 && Number.isFinite(value))).toBe(true))
    }
    expect(start).toHaveBeenCalledOnce()
    await expect(monitor('off')).resolves.toMatchObject({ active: false, mode: 'off' })
    expect(host.isTestSession()).toBe(false)
  } finally {
    await host.shutdown()
  }
})
