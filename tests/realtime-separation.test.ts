import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RealtimeSeparationService } from '../src/main/realtime-separation.js'
import { DEFAULT_REALTIME_CONFIG, desktopRealtimeConfig, realtimeConfigSchema, realtimePassed, type RealtimeMetrics } from '../packages/shared/src/realtime-separation.js'
import type { AppPaths } from '../src/main/paths.js'
import type { RuntimeManager } from '../src/main/runtime.js'
import type { BandBuddyDatabase } from '../src/main/database.js'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), run: vi.fn(), download: vi.fn(), installSprime: vi.fn() }))
const checkRoute = vi.fn()
const onLevels = vi.fn()
const onChanged = vi.fn()
vi.mock('electron', () => ({ app: { getAppMetrics: () => [{ pid: 17 }] }, shell: { openExternal: vi.fn() } }))
vi.mock('../src/main/process.js', () => ({ spawnSafe: mocks.spawn, runProcess: mocks.run }))
vi.mock('node:fs', () => ({ existsSync: () => true, statSync: (file: string) => ({ size: file.endsWith('.gguf') ? 58031904 : 10, mtimeMs: 100 }) }))
vi.mock('../src/main/runtime-network.js', () => ({ RuntimeNetwork: class { download = mocks.download; close() {} } }))
vi.mock('../src/main/artifact-download.js', () => ({ artifactValid: async (file: string) => file.endsWith('.gguf') }))
vi.mock('../src/main/sprime-model.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/sprime-model.js')>(), installSprime: mocks.installSprime
}))
const devices = [{ id: 'source', name: 'virtual', kind: 'loopback', input: true, output: true }, { id: 'sink', name: 'speaker', kind: 'device', input: false, output: true }]
const metrics: RealtimeMetrics = { passed: true, signalVerified: true, p99Ms: 50, maxMs: 70, latencyMs: 500, inputDrops: 0, underruns: 0, overflows: 0, clockErrors: 0 }
let sqlite: DatabaseSync, service: RealtimeSeparationService, child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough }
let busy = false, job = false, baseReady = true
beforeEach(() => {
  busy = false; job = false; baseReady = true; sqlite = new DatabaseSync(':memory:')
  mocks.run.mockResolvedValue({ code: 0, stdout: JSON.stringify({ type: 'devices', devices }) })
  mocks.spawn.mockImplementation((_command, _args, options) => {
    child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() })
    child.stdin.on('data', data => { if (JSON.parse(data.toString()).op === 'stop') queueMicrotask(() => child.emit('close', 0)) })
    options.signal.addEventListener('abort', () => queueMicrotask(() => child.emit('close', 1)), { once: true })
    return child
  })
  service = createService()
  service.configure({ ...DEFAULT_REALTIME_CONFIG, source: 'source', output: 'sink' })
})
function createService(preset?: typeof desktopRealtimeConfig): RealtimeSeparationService {
  return new RealtimeSeparationService({ audioHostExecutable: () => '/native/host' } as AppPaths,
    { sqlite, getSettings: () => ({ modelRoot: '/models' }) } as unknown as BandBuddyDatabase,
    { getInfo: () => ({ status: baseReady ? 'ready' : 'missing', selectedDevice: 'cuda', torchVersion: baseReady ? 'test' : null }), onChange: vi.fn(), workerScript: () => '/worker/worker.py', pythonExecutable: () => '/python' } as unknown as RuntimeManager,
    onChanged, () => busy, () => job, vi.fn(), onLevels, checkRoute, preset)
}
afterEach(async () => { await service.shutdown(); sqlite.close(); vi.clearAllMocks() })
async function startWithoutTest(): Promise<void> {
  const count = mocks.spawn.mock.calls.length
  await service.begin(false)
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(count + 1))
  const args = mocks.spawn.mock.calls[count]![1] as string[]
  expect(args).toContain('--model-root')
  expect(args).not.toContain('--test')
  expect(args).not.toContain('--monitor')
  child.stdout.write(JSON.stringify({ type: 'phase', phase: 'running', message: '实时分轨运行中' }) + '\n')
  expect(service.state().phase).toBe('running')
  await service.stop()
}
async function testSuccess(): Promise<void> {
  const expectedSpawns = mocks.spawn.mock.calls.length + 1
  await service.begin(true)
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(expectedSpawns))
  child.stdout.write(JSON.stringify({ type: 'result', result: metrics }) + '\n')
  child.emit('close', 0)
  await vi.waitFor(() => expect(service.active).toBe(false))
}
describe('realtime recommendations and lifecycle', () => {
  it('pins desktop upgrades and subsequent configuration to Stream without resetting the mix or route', async () => {
    const previous = service.state().config
    previous.model = 'demucs'
    previous.rate = 44100
    previous.backend = 'cpu'
    previous.profile = 'lowLatency'
    previous.channels.vocals.gain = -5
    previous.channels.bass.mute = true
    previous.master.gain = -3
    service.configure(previous)
    await service.shutdown()
    service = createService(desktopRealtimeConfig)
    const expected = { ...previous, model: 'sprime-v2', backend: 'auto', rate: 48000 }
    expect(service.state().config).toEqual(expected)
    service.configure({ ...previous, model: 'base', profile: 'smooth' })
    expect(service.state().config).toEqual({ ...expected, profile: 'smooth' })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('restores the original six-stem selection and its last test without changing the selected route', async () => {
    const config = { source: 'source', output: 'sink', rate: 44100, profile: 'lowLatency', backend: 'cpu', mode: 'remove', stems: ['piano', 'guitar'] }
    await service.shutdown()
    sqlite.prepare('UPDATE realtime_separation_settings SET value=? WHERE id=1').run(JSON.stringify({
      config, lastTest: { at: '2026-01-01', config: { ...config, mode: 'solo' }, metrics }
    }))
    service = createService()
    expect(service.state()).toMatchObject({
      config: { model: 'demucs', profile: 'lowLatency', backend: 'cpu', rate: 44100, source: 'source', output: 'sink',
        channels: { guitar: { mute: true }, piano: { mute: true }, vocals: { mute: false } } },
      lastTest: { config: { model: 'demucs', channels: { guitar: { solo: true }, piano: { solo: true } } }, metrics },
      testStatus: 'untested'
    })
    await startWithoutTest()
    expect(mocks.download).not.toHaveBeenCalled()
  })
  it('restores a four-channel Base mix without dropping its master or inventing soloed tracks', async () => {
    const { model, channels: { piano, guitar, ...channels }, ...route } = service.state().config
    const config = { ...route, channels, master: { gain: -3, mute: false } }
    config.channels.vocals.gain = -5
    await service.shutdown()
    sqlite.prepare('UPDATE realtime_separation_settings SET value=? WHERE id=1').run(JSON.stringify({ config }))
    service = createService()
    expect(service.state().config).toEqual({ ...config, model, channels: { ...channels, guitar, piano } })
  })
  it.each(['auto', 'cpu', 'cuda', 'mps'] as const)('uses the existing six-stem environment for Demucs on %s', async backend => {
    expect(await service.capabilities()).toMatchObject({ ready: true, demucsReady: true })
    service.configure({ ...service.state().config, model: 'demucs', backend })
    await testSuccess()
    await startWithoutTest()
    expect(mocks.download).not.toHaveBeenCalled()
    for (const [, args] of mocks.spawn.mock.calls) {
      expect(args[args.indexOf('--model-root') + 1]).toBe('/models')
      expect(args[args.indexOf('--device') + 1]).toBe(backend === 'auto' ? 'cuda' : backend)
      expect(JSON.parse(args[args.indexOf('--config') + 1])).toMatchObject({ model: 'demucs', channels: DEFAULT_REALTIME_CONFIG.channels })
    }
    expect(service.state().testStatus).toBe('passed')
  })
  it('requires the six-stem runtime only for separation, not for original monitoring', async () => {
    baseReady = false
    expect(await service.capabilities()).toMatchObject({ ready: true, demucsReady: false })
    const config = { ...service.state().config, model: 'demucs' }
    for (const profile of ['buffered', 'balanced']) expect(() => service.configure({ ...config, profile })).toThrow()
    expect(() => service.configure({ ...config, backend: 'vulkan' })).toThrow()
    service.configure(config)
    await service.begin(false)
    await vi.waitFor(() => expect(service.active).toBe(false))
    expect(service.state().message).toContain('Demucs')
    expect(mocks.spawn).not.toHaveBeenCalled()
    await service.monitor()
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce())
    expect(mocks.spawn.mock.calls[0]![1]).toContain('--monitor')
    await service.stop()
    expect(mocks.download).not.toHaveBeenCalled()
  })
  it.each(['base', 'sprime-v2', 'demucs'] as const)('keeps %s playback alive during long inference stalls and recovers without restarting', async model => {
    service.configure({ ...service.state().config, model })
    vi.useFakeTimers()
    try {
      await service.begin(false)
      await vi.advanceTimersByTimeAsync(10)
      const write = (event: unknown) => child.stdout.write(JSON.stringify(event) + '\n')
      write({ type: 'phase', phase: 'starting', message: '正在检查音频链路' })
      await vi.advanceTimersByTimeAsync(21000)
      expect(service.active).toBe(true)
      write({ type: 'phase', phase: 'running', message: '实时分轨运行中' })
      const delayed = { ...metrics, passed: false, underruns: 52, inputDrops: 32, overflows: 14, clockErrors: 2, lateFrames: 78, maxMs: 2500, latencyMs: 3100 }
      write({ type: 'metrics', metrics: delayed, progress: 1 })
      await vi.advanceTimersByTimeAsync(125000)
      expect(service.state()).toMatchObject({ phase: 'running', metrics: delayed })
      expect(service.active).toBe(true)
      write({ type: 'metrics', metrics, progress: 1 })
      expect(service.state()).toMatchObject({ phase: 'running', metrics })
      expect(mocks.spawn).toHaveBeenCalledOnce()
      await service.stop()
      expect(service.active).toBe(false)
    } finally { vi.useRealTimers() }
  })
  it('lets the user release an unresponsive session after an extended stall', async () => {
    vi.useFakeTimers()
    try {
      await service.begin(false)
      await vi.advanceTimersByTimeAsync(10)
      child.stdout.write(JSON.stringify({ type: 'phase', phase: 'running', message: '分轨中' }) + '\n')
      child.stdin.removeAllListeners('data')
      await vi.advanceTimersByTimeAsync(31000)
      expect(service.state().phase).toBe('running')
      const stopped = service.stop()
      await vi.advanceTimersByTimeAsync(3900)
      expect(service.state().phase).toBe('stopping')
      await vi.advanceTimersByTimeAsync(200)
      expect((await stopped).phase).toBe('idle')
      expect(service.active).toBe(false)
    } finally { vi.useRealTimers() }
  })
  it('imports S′ only when idle and clears the old assessment after a successful replacement', async () => {
    service.configure({ ...service.state().config, model: 'sprime-v2' })
    await testSuccess()
    await service.begin(false)
    await expect(service.importSprime('/new.gguf')).rejects.toThrow('请先停止')
    expect(mocks.installSprime).not.toHaveBeenCalled()
    await service.stop()
    mocks.installSprime.mockRejectedValueOnce(new Error('无效文件'))
    await expect(service.importSprime('/bad.gguf')).rejects.toThrow('无效文件')
    expect(service.state().testStatus).toBe('passed')
    await expect(service.importSprime('/new.gguf')).resolves.toBe(true)
    expect(mocks.installSprime).toHaveBeenLastCalledWith('/new.gguf', expect.stringMatching(/subroformer[\\/]sprime_v2_f16\.gguf$/))
    expect(service.state()).toMatchObject({ testStatus: 'untested', metrics: null })
    expect(mocks.download).not.toHaveBeenCalled()
  })
  it('scans devices, previews and starts S′ while the offline self-test is missing', async () => {
    baseReady = false
    expect(await service.capabilities()).toMatchObject({ ready: true, baseReady: false, devices })
    await service.begin(false)
    await vi.waitFor(() => expect(service.active).toBe(false))
    expect(service.state().message).toContain('Base 分轨环境尚未就绪')
    expect(mocks.spawn).not.toHaveBeenCalled()
    await service.monitor()
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce())
    expect(mocks.spawn.mock.calls[0]![1]).toContain('--monitor')
    await service.stop()
    service.configure({ ...service.state().config, model: 'sprime-v2' })
    await testSuccess()
    baseReady = true
    await service.capabilities()
    expect(service.state().testStatus).toBe('passed')
  })
  it('keeps legacy settings on Base and qualifies the native model independently of Torch', async () => {
    const { model, ...old } = service.state().config
    expect(realtimeConfigSchema.parse(old).model).toBe('base')
    expect(model).toBe('base')
    expect(() => service.configure({ ...old, model: 'sprime-v2', backend: 'cuda' })).toThrow()
    expect(() => service.configure({ ...old, backend: 'vulkan' })).toThrow()
    await testSuccess()
    expect(mocks.download).toHaveBeenCalledOnce()
    expect(mocks.download.mock.calls[0]![0].urls.map((url: string) => new URL(url).hostname)).toEqual(['modelscope.cn', 'huggingface.co'])
    const next = service.configure({ ...old, model: 'sprime-v2' })
    expect(next.testStatus).toBe('untested')
    expect(next.metrics).toBeNull()
    await testSuccess()
    expect(mocks.download).toHaveBeenCalledOnce()
    const args = mocks.spawn.mock.calls[1]![1] as string[]
    expect(args[args.indexOf('--device') + 1]).toBe(process.platform === 'darwin' ? 'metal' : 'vulkan')
    expect(JSON.parse(args[args.indexOf('--config') + 1]!)).toMatchObject({ model: 'sprime-v2' })
    expect(service.state().testStatus).toBe('passed')
    expect(service.configure(old).testStatus).toBe('untested')
  })
  it('explains a connection reset and retries weights on direct start', async () => {
    mocks.download.mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
    await service.begin(true)
    await vi.waitFor(() => expect(service.active).toBe(false))
    expect(service.state()).toMatchObject({ phase: 'failed', testStatus: 'untested' })
    expect(service.state().message).toMatch(/Base 权重下载失败.*ERR_CONNECTION_RESET.*代理/)
    expect(mocks.spawn).not.toHaveBeenCalled()
    await startWithoutTest()
    expect(mocks.download).toHaveBeenCalledTimes(2)
  })
  it('checks the S′ hop and latency budgets independently for each tier', () => {
    expect(realtimeConfigSchema.safeParse({ ...DEFAULT_REALTIME_CONFIG, profile: 'balanced' }).success).toBe(false)
    for (const [profile, hop, limit] of [['lowLatency', 80, 300], ['balanced', 80, 400], ['smooth', 160, 500], ['buffered', 240, 850]] as const) {
      const config = realtimeConfigSchema.parse({ ...DEFAULT_REALTIME_CONFIG, model: 'sprime-v2', profile })
      const boundary = { ...metrics, p99Ms: hop * .8, maxMs: hop, latencyMs: limit }
      expect(realtimePassed(config, boundary)).toBe(true)
      expect(realtimePassed(config, { ...boundary, p99Ms: boundary.p99Ms + .01 })).toBe(false)
      expect(realtimePassed(config, { ...boundary, maxMs: hop + .01 })).toBe(false)
      expect(realtimePassed(config, { ...boundary, latencyMs: limit + .01 })).toBe(false)
    }
  })
  it('previews the source without a model, respects route conflicts and leaves the assessment unchanged', async () => {
    busy = true
    await expect(service.monitor()).rejects.toThrow('录音')
    busy = false
    const config = service.state().config
    service.configure({ ...config, output: config.source })
    await expect(service.monitor()).rejects.toThrow('不同')
    service.configure(config)
    await service.monitor()
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce())
    const args = mocks.spawn.mock.calls[0]![1]
    expect(args).toContain('--monitor')
    expect(args).not.toContain('--model-root')
    expect(args).not.toContain('--test')
    child.stdout.write(JSON.stringify({ type: 'phase', phase: 'monitoring', message: '正在试听' }) + '\n')
    expect(service.state().phase).toBe('monitoring')
    const levels = { vocals: 0, bass: 0, drums: 0, other: 0, left: .1, right: .2, reductionDb: 0 }
    child.stdout.write(JSON.stringify({ type: 'levels', levels }) + '\n')
    expect(onLevels).toHaveBeenCalledWith(levels)
    child.stdout.write(JSON.stringify({ type: 'result', result: metrics }) + '\n')
    await service.stop()
    expect(service.state()).toMatchObject({ phase: 'idle', testStatus: 'untested', lastTest: null })
    expect(mocks.download).not.toHaveBeenCalled()
    await testSuccess()
    await service.monitor()
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3))
    await service.stop()
    expect(service.state().testStatus).toBe('passed')
  })
  it('starts without testing while keeping the recommendation criteria', async () => {
    await startWithoutTest()
    expect(mocks.download).toHaveBeenCalledOnce()
    expect(realtimePassed(DEFAULT_REALTIME_CONFIG, metrics)).toBe(true)
    expect(realtimePassed({ ...DEFAULT_REALTIME_CONFIG, profile: 'lowLatency' }, metrics)).toBe(false)
    expect(realtimePassed(DEFAULT_REALTIME_CONFIG, { ...metrics, signalVerified: false })).toBe(false)
    expect(realtimePassed(DEFAULT_REALTIME_CONFIG, { ...metrics, underruns: 1 })).toBe(false)
  })
  it.each([
    [{ ...metrics, passed: false, underruns: 1 }, '输出出现欠载'],
    [{ ...metrics, passed: false, underruns: 1, deviceUnderruns: 0 }, '分轨音频未及时供给'],
    [{ ...metrics, passed: false, underruns: 1, deviceUnderruns: 1 }, '播放设备输出缓冲欠载'],
    [{ ...metrics, passed: false, signalVerified: false }, '未识别到测试音'],
    [{ ...metrics, latencyMs: 1150 }, '设备链路延迟不达标']
  ] as const)('advises against a failed setup without blocking playback for %s', async (result, reason) => {
    await service.begin(true)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce())
    child.stdout.write(JSON.stringify({ type: 'result', result }) + '\n')
    child.emit('close', 0)
    await vi.waitFor(() => expect(service.active).toBe(false))
    expect(service.state().testStatus).toBe('notRecommended')
    expect(service.state().message).toContain(reason)
    expect(service.state().message).toContain('不推荐')
    await startWithoutTest()
    expect(service.state().testStatus).toBe('notRecommended')
    expect(service.configure({ ...service.state().config, rate: 44100 }).testStatus).toBe('untested')
  })
  it('checks device availability and recording conflicts even on direct start', async () => {
    busy = true
    await expect(service.begin(false)).rejects.toThrow('录音')
    busy = false
    mocks.run.mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ type: 'devices', devices: devices.slice(0, 1) }) })
    await service.begin(false)
    await vi.waitFor(() => expect(service.active).toBe(false))
    expect(service.state()).toMatchObject({ phase: 'failed', message: '所选音频设备已断开' })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('enforces the measured buffered playback limit and processing headroom', () => {
    const config = { ...DEFAULT_REALTIME_CONFIG, profile: 'buffered' as const }
    const boundary = { ...metrics, p99Ms: 400, maxMs: 500, latencyMs: 2000 }
    expect(realtimePassed(config, boundary)).toBe(true)
    for (const failure of [{ latencyMs: 2001 }, { maxMs: 501 }, { p99Ms: 401 }, { p99Ms: 0 }, { clockErrors: 1 }, { lateFrames: 1 }]) {
      expect(realtimePassed(config, { ...boundary, ...failure })).toBe(false)
    }
  })
  it('upgrades saved mixes, keeps master settings and never saves a live comparison', async () => {
    const { master, ...legacy } = service.state().config
    expect(realtimeConfigSchema.parse(legacy).master).toEqual(master)
    await testSuccess()
    const mix = { channels: legacy.channels, master: { gain: -4.5, mute: true }, original: true }
    service.mix(mix)
    expect(service.state().testStatus).toBe('passed')
    expect(() => service.mix({ ...mix, master: { gain: 6.1, mute: false } })).toThrow()
    expect(() => service.mix({ ...mix, original: 'true' })).toThrow()
    await service.stop()
    const row = sqlite.prepare('SELECT value FROM realtime_separation_settings WHERE id=1').get() as { value: string }
    expect(JSON.parse(row.value).config).toEqual({ ...legacy, master: mix.master })
    await service.begin(false)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2))
    const args = mocks.spawn.mock.calls.at(-1)![1]
    const config = JSON.parse(args[args.indexOf('--config') + 1])
    expect(config.master).toEqual(mix.master)
    expect(config.original).toBeUndefined()
  })
  it('allows mix changes after passing but clears the recommendation for changed settings', async () => {
    await testSuccess()
    expect(service.state().testStatus).toBe('passed')
    service.mix({ channels: { ...DEFAULT_REALTIME_CONFIG.channels, drums: { ...DEFAULT_REALTIME_CONFIG.channels.drums, solo: true } } })
    expect(service.state().testStatus).toBe('passed')
    service.configure({ ...service.state().config, rate: 44100 })
    expect(service.state().metrics).toBeNull()
    expect(service.state().lastTest?.config.rate).toBe(48000)
    expect(service.state().testStatus).toBe('untested')
    await startWithoutTest()
  })
  it('acknowledges changes without a session snapshot and persists the latest edit on stop', async () => {
    const channels = structuredClone(DEFAULT_REALTIME_CONFIG.channels)
    onChanged.mockClear()
    channels.bass.gain = -8
    expect(service.mix({ channels })).toBeUndefined()
    channels.bass.gain = -2.5
    service.mix({ channels })
    expect(onChanged).not.toHaveBeenCalled()
    expect(() => service.mix({ channels: { ...channels, vocals: { ...channels.vocals, gain: 8 } } })).toThrow()
    await service.stop()
    const row = sqlite.prepare('SELECT value FROM realtime_separation_settings WHERE id=1').get() as { value: string }
    expect(JSON.parse(row.value).config.channels).toEqual(channels)
  })
  it('reserves the current route while waiting and checks a newly opened monitor before starting audio', async () => {
    expect(service.activeRoute).toBeNull()
    checkRoute.mockImplementationOnce(() => { throw new Error('录音轨监听') })
    await expect(service.begin(false)).rejects.toThrow('录音轨监听')
    expect(service.activeRoute).toBeNull()
    job = true
    await service.begin(false)
    expect(service.activeRoute).toEqual({ source: 'source', output: 'sink' })
    checkRoute.mockImplementationOnce(() => { throw new Error('输出冲突') })
    job = false
    await vi.waitFor(() => expect(service.state()).toMatchObject({ phase: 'failed', message: '输出冲突' }))
    expect(checkRoute).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'source', output: 'sink' }))
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(service.activeRoute).toBeNull()
  })
  it('can cancel while waiting without spawning a worker', async () => {
    job = true; await service.begin(true)
    expect(service.state().phase).toBe('waiting')
    await expect(service.begin(true)).rejects.toThrow('已在运行')
    await service.stop()
    expect(service.active).toBe(false)
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('excludes recording and releases an opened worker on stop', async () => {
    busy = true; await expect(service.begin(true)).rejects.toThrow('录音')
    busy = false; await service.begin(true)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled())
    await service.stop()
    expect(service.state()).toMatchObject({ phase: 'idle', testStatus: 'untested' })
  })
  it('clears the recommendation after device disappearance and worker errors', async () => {
    await testSuccess()
    await service.begin(false)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2))
    child.stdout.write(JSON.stringify({ type: 'error', error: 'DEVICE_DISCONNECTED' }) + '\n'); child.emit('close', 1)
    await vi.waitFor(() => expect(service.state().phase).toBe('failed'))
    expect(service.state().testStatus).toBe('untested')
  })
  it.each(['PERMISSION_DENIED', 'INFERENCE_TIMEOUT', 'BUFFER_OVERFLOW'])('releases and permits retesting after %s', async error => {
    await service.begin(true)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled())
    child.stdout.write(JSON.stringify({ type: 'error', error }) + '\n'); child.emit('close', 1)
    await vi.waitFor(() => expect(service.active).toBe(false))
    expect(service.state()).toMatchObject({ phase: 'failed', testStatus: 'untested', message: error })
    await testSuccess()
    expect(service.state().testStatus).toBe('passed')
  })
  it('keeps playback on the selected route when unrelated devices change', async () => {
    await service.begin(false)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1))
    child.stdout.write(JSON.stringify({ type: 'phase', phase: 'running', message: 'running' }) + '\n')
    service.devicesChanged()
    mocks.run.mockResolvedValue({ code: 0, stdout: JSON.stringify({ type: 'devices', devices: [...devices, { ...devices[1], id: 'other' }] }) })
    await service.capabilities()
    expect(service.state().phase).toBe('running')
    expect(service.active).toBe(true)
    mocks.run.mockResolvedValue({ code: 0, stdout: JSON.stringify({ type: 'devices', devices: devices.slice(0, 1) }) })
    await service.capabilities()
    await vi.waitFor(() => expect(service.active).toBe(false))
  })
  it('invalidates the recommendation on device topology change and sleep', async () => {
    await testSuccess()
    mocks.run.mockResolvedValue({ code: 0, stdout: JSON.stringify({ type: 'devices', devices: devices.slice(0, 1) }) })
    await service.capabilities()
    expect(service.state().testStatus).toBe('untested')
    mocks.run.mockResolvedValue({ code: 0, stdout: JSON.stringify({ type: 'devices', devices }) })
    await testSuccess()
    await service.invalidate('系统已休眠')
    expect(service.state().testStatus).toBe('untested')
    await startWithoutTest()
  })
  it('applies mix updates without interrupting playback and awaits duplicate stops', async () => {
    await testSuccess()
    await service.begin(false)
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2))
    const writes = vi.spyOn(child.stdin, 'write')
    const mix = { channels: DEFAULT_REALTIME_CONFIG.channels, master: { gain: -6, mute: false }, original: true }
    service.mix(mix)
    expect(writes).toHaveBeenCalledWith(JSON.stringify({ op: 'mix', ...mix }) + '\n')
    expect(service.active).toBe(true)
    await Promise.all([service.stop(), service.stop()])
    expect(service.active).toBe(false)
    expect(service.state().testStatus).toBe('passed')
  })
  it('kills an unresponsive inference worker and clears the recommendation', async () => {
    vi.useFakeTimers()
    try {
      await service.begin(true)
      await vi.advanceTimersByTimeAsync(121000)
      expect(service.active).toBe(false)
      expect(service.state()).toMatchObject({ phase: 'failed', testStatus: 'untested' })
      expect(service.state().message).toContain('响应超时')
    } finally { vi.useRealTimers() }
  })
  it('forwards only live validated peaks without rerendering session state or hiding inference timeouts', async () => {
    vi.useFakeTimers()
    try {
      await service.begin(true)
      await vi.advanceTimersByTimeAsync(10)
      const write = (event: unknown) => child.stdout.write(JSON.stringify(event) + '\n')
      const levels = { vocals: .25, bass: 0, drums: 1.25, other: .5, left: .4, right: .8, reductionDb: 2 }
      write({ type: 'levels', levels })
      expect(onLevels).not.toHaveBeenCalled()
      write({ type: 'phase', phase: 'testing', message: '测试中' })
      onChanged.mockClear()
      await vi.advanceTimersByTimeAsync(12000)
      write({ type: 'levels', levels: { ...levels, bass: -1 } })
      write({ type: 'levels', levels: { ...levels, reductionDb: -1 } })
      write({ type: 'levels', levels })
      expect(onLevels).toHaveBeenCalledExactlyOnceWith(levels)
      expect(onChanged).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      expect(service.state().phase).toBe('failed')
      expect(service.state().message).toContain('响应超时')
    } finally { vi.useRealTimers() }
  })
})
