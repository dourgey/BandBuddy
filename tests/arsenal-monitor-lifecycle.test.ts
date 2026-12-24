import { expect, it, vi } from 'vitest'
import { defaultEffectChain } from '../packages/shared/src/arsenal.js'
import { ArsenalService } from '../src/main/arsenal.js'
vi.mock('electron', () => ({ dialog: {} }))
it('serializes a stop behind an in-flight monitor start before releasing the device', async () => {
  let resolveStart!: (value: object) => void
  const host = { onEvent: vi.fn(), startTest: vi.fn(() => new Promise(resolve => { resolveStart = resolve })), stopTest: vi.fn(async () => undefined) }
  const recording = { isActive: () => false, arsenalDeviceConfiguration: async () => ({}) }
  const service = new ArsenalService({ dataRoot: '.' } as never, {} as never, {} as never, host as never, recording as never, vi.fn(), vi.fn(), () => false)
  const chain = { ...defaultEffectChain(), modules: [] }
  const start = service.monitor('wet', chain)
  await vi.waitFor(() => expect(host.startTest).toHaveBeenCalledOnce())
  const stop = service.stopMonitor()
  expect(host.stopTest).not.toHaveBeenCalled()
  resolveStart({ sampleRate: 48000 })
  await Promise.all([start, stop])
  expect(host.stopTest).toHaveBeenCalledOnce()
  expect(service.monitorState()).toMatchObject({ active: false, mode: 'off' })
})

it('monitors a recording track without recording, switches its tone live and protects the current owner', async () => {
  let active = false
  const host = { onEvent: vi.fn(), startTest: vi.fn(async () => ({ sampleRate: 48000 })), stopTest: vi.fn(async () => undefined), setEffects: vi.fn(async () => undefined) }
  const recording = { isActive: () => active, getState: () => ({ recordingTrackId: 'one' }), arsenalDeviceConfiguration: async () => ({ inputChannel: 1 }) }
  const write = vi.fn()
  const db = { getRecordingTrack: () => ({}), getSong: () => null, sqlite: { prepare: () => ({ run: write }) } }
  const service = new ArsenalService({ dataRoot: '.' } as never, db as never, {} as never, host as never, recording as never, vi.fn(), vi.fn(), () => false)
  const chain = { ...defaultEffectChain(), modules: [] }
  await service.setTrack('one', { enabled: false, presetId: null, chain, monitorMode: 'dry' })
  expect(host.startTest).toHaveBeenCalledWith(expect.objectContaining({ inputChannel: 1, monitorMode: 1 }))
  expect(service.monitorState()).toMatchObject({ active: true, trackId: 'one', mode: 'dry' })
  await service.setTrack('one', { enabled: true, presetId: null, chain, monitorMode: 'wet' })
  expect(host.startTest).toHaveBeenCalledOnce()
  expect(host.setEffects).toHaveBeenCalledWith(expect.objectContaining({ mode: 2 }))
  await service.monitor('off', chain, 'other')
  expect(host.stopTest).not.toHaveBeenCalled()
  await service.stopMonitor()
  active = true
  await service.setTrack('one', { enabled: true, presetId: null, chain, monitorMode: 'off' })
  expect(host.setEffects).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 0 }))
  expect(host.startTest).toHaveBeenCalledOnce()
  expect(write).toHaveBeenCalledTimes(3)
})

it.each(['wasapi-shared', 'coreaudio', 'wasapi-exclusive', 'asio'])('accepts redirected accompaniment only when %s needs device handoff', async backend => {
  const host = { onEvent: vi.fn(), startTest: vi.fn(async () => ({ sampleRate: 48000 })), stopTest: vi.fn(async () => undefined), arsenalPcm: vi.fn(async () => true) }
  const recording = { isActive: () => false, arsenalDeviceConfiguration: async () => ({ backend }) }
  const service = new ArsenalService({ dataRoot: '.' } as never, {} as never, {} as never, host as never, recording as never, vi.fn(), vi.fn(), () => false)
  const state = await service.monitor('dry', { ...defaultEffectChain(), modules: [] })
  const redirects = backend === 'asio' || backend === 'wasapi-exclusive'
  expect(state.redirectBrowserOutput).toBe(redirects)
  expect(await service.feed({ bus: 0, sampleRate: 48000, samples: [.2, .2] })).toBe(redirects)
  expect(host.arsenalPcm).toHaveBeenCalledTimes(redirects ? 1 : 0)
})

function pairedMonitor(backend = 'wasapi-shared', outputEndpointId = 'headphones') {
  let realtime: { source: string; output: string } | null = null
  const host = {
    onEvent: vi.fn(), startTest: vi.fn(async () => ({ sampleRate: 48000 })),
    stopTest: vi.fn(async () => undefined), setEffects: vi.fn(async () => undefined)
  }
  const config = { backend, outputName: 'Interface', outputEndpointId }
  const recording = { isActive: () => false, arsenalDeviceConfiguration: vi.fn(async (_id?: string) => config) }
  const service = new ArsenalService({ dataRoot: '.' } as never, { getRecordingTrack: () => ({}), getSong: () => null } as never,
    {} as never, host as never, recording as never, vi.fn(), vi.fn(), () => false, () => realtime)
  const route = { source: 'loopback', output: 'headphones' }
  return { service, host, recording, config, chain: { ...defaultEffectChain(), modules: [] }, route, enable: () => { realtime = route } }
}

it('opens an independent audible monitor on the shared realtime output and switches effects in place', async () => {
  const { service, host, recording, chain, route, enable } = pairedMonitor()
  enable()
  expect(await service.monitor('dry', chain)).toMatchObject({ active: true, mode: 'dry', outputEndpointId: route.output, outputName: 'Interface' })
  expect(recording.arsenalDeviceConfiguration).toHaveBeenCalledWith(route.output)
  expect(host.startTest).toHaveBeenCalledWith(expect.objectContaining({ monitorMode: 1, monitorGain: 1 }))
  expect(service.ownsMonitorSession).toBe(true)
  await service.monitor('wet', chain)
  expect(host.startTest).toHaveBeenCalledOnce()
  expect(host.setEffects).toHaveBeenCalledWith(expect.objectContaining({ mode: 2, monitorGain: 1 }))
  await expect(service.monitor('dry', chain, 'track')).rejects.toThrow('录音轨')
  expect(service.monitorState().mode).toBe('wet')
  expect(await service.monitor('off', chain)).toMatchObject({ active: false, outputEndpointId: undefined })
  expect(service.ownsMonitorSession).toBe(false)
  expect(host.stopTest).toHaveBeenCalledOnce()
})

it('checks the live endpoint when starting realtime, including a pending monitor open', async () => {
  const { service, host, chain, config, route } = pairedMonitor()
  let resolve!: () => void
  host.startTest.mockImplementationOnce(() => new Promise(done => { resolve = () => done({ sampleRate: 48000 }) }))
  const open = service.monitor('wet', chain)
  await vi.waitFor(() => expect(host.startTest).toHaveBeenCalledOnce())
  expect(service.ownsMonitorSession).toBe(true)
  expect(() => service.assertRealtimeCompatible(route)).not.toThrow()
  const wrong = { source: 'headphones', output: 'loopback' }
  expect(() => service.assertRealtimeCompatible(wrong)).toThrow('音频来源')
  resolve()
  await open
  config.outputEndpointId = 'other'
  expect(() => service.assertRealtimeCompatible(wrong)).toThrow('音频来源')
  await service.stopMonitor()
  expect(() => service.assertRealtimeCompatible(wrong)).not.toThrow()
  await service.monitor('wet', chain, 'track')
  expect(() => service.assertRealtimeCompatible(route)).toThrow('录音轨')
  await service.stopMonitor()
})

it.each([
  ['wasapi-shared', 'loopback', '音频来源'],
  ['wasapi-exclusive', 'headphones', '共享模式']
])('rejects conflicting %s playback on %s in either order without stopping the existing stream', async (backend, output, reason) => {
  const { service, host, chain, route } = pairedMonitor(backend, output)
  await service.monitor('dry', chain)
  expect(() => service.assertRealtimeCompatible(route)).toThrow(reason)
  expect(host.stopTest).not.toHaveBeenCalled()
  await service.stopMonitor()
  const second = pairedMonitor(backend, output)
  second.enable()
  await expect(second.service.monitor('wet', chain)).rejects.toThrow(reason)
  expect(second.host.startTest).not.toHaveBeenCalled()
  expect(second.service.ownsMonitorSession).toBe(false)
})

it('rechecks routing if realtime starts during device enumeration and releases ownership on host errors', async () => {
  const { service, host, chain, config, recording, enable } = pairedMonitor('wasapi-shared', 'loopback')
  recording.arsenalDeviceConfiguration.mockImplementationOnce(async () => { enable(); return config })
  await expect(service.monitor('dry', chain)).rejects.toThrow('音频来源')
  expect(host.startTest).not.toHaveBeenCalled()
  config.outputEndpointId = 'headphones'
  host.startTest.mockRejectedValueOnce(new Error('unplugged'))
  await expect(service.monitor('dry', chain)).rejects.toThrow('unplugged')
  expect(service.ownsMonitorSession).toBe(false)
})
