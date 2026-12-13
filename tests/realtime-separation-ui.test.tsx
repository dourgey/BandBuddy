// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RealtimeSeparation from '../src/renderer/src/pages/RealtimeSeparation.js'
import { DEFAULT_REALTIME_CONFIG, type RealtimeLevels, type RealtimeState, type RealtimeSeparationApi } from '../packages/shared/src/realtime-separation.js'
import type { BandBuddyApi } from '../packages/shared/src/bridge.js'

let state: RealtimeState, api: RealtimeSeparationApi, notify: (state: RealtimeState) => void
let levels: (values: RealtimeLevels) => void
const unsubscribeLevels = vi.fn()
const onToast = vi.fn()
beforeEach(() => {
  state = { phase: 'idle', config: { ...DEFAULT_REALTIME_CONFIG, source: 'virtual', output: 'speaker' }, testStatus: 'untested', message: '可直接开始', progress: 0, metrics: null, lastTest: null }
  api = {
    state: vi.fn(async () => state), capabilities: vi.fn(async () => ({ supported: true, platform: 'win32', ready: true, baseReady: true, device: 'cuda', devices: [
      { id: 'virtual', name: 'Virtual', input: true, output: true, kind: 'loopback' }, { id: 'speaker', name: 'Speaker', input: false, output: true, kind: 'device' }
    ] })),
    configure: vi.fn(async config => (state = { ...state, config, testStatus: 'untested' })),
    importSprime: vi.fn(async () => false),
    mix: vi.fn(async input => { state = { ...state, config: { ...state.config, ...input } } }),
    monitor: vi.fn(async () => (state = { ...state, phase: 'monitoring' })),
    test: vi.fn(async () => (state = { ...state, phase: 'testing' })),
    start: vi.fn(async () => (state = { ...state, phase: 'running' })),
    stop: vi.fn(async () => (state = { ...state, phase: 'idle' })),
    openSetup: vi.fn(async () => {}), onChanged: callback => { notify = callback; return () => {} },
    onLevels: callback => { levels = callback; return unsubscribeLevels }
  }
  window.bandbuddy = { realtimeSeparation: api } as BandBuddyApi
})
afterEach(() => { cleanup(); vi.clearAllMocks() })
describe('realtime page', () => {
  it('offers the balanced short-hop queue only on S′ and falls back to smooth on Base', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    const model = screen.getByLabelText('分轨模型')
    expect(screen.queryByText('均衡')).toBeNull()
    fireEvent.change(model, { target: { value: 'sprime-v2' } })
    const balanced = await screen.findByRole('button', { name: /均衡.*400 ms/ })
    expect(balanced.title).toContain('每块 80 ms')
    fireEvent.click(balanced)
    await waitFor(() => expect(balanced.getAttribute('aria-pressed')).toBe('true'))
    fireEvent.change(model, { target: { value: 'base' } })
    await waitFor(() => expect(screen.queryByText('均衡')).toBeNull())
    expect(state.config.profile).toBe('smooth')
  })

  it('switches model budgets and backends and offers testing before an optional import', async () => {
    const base = await api.capabilities()
    vi.mocked(api.capabilities).mockResolvedValue({ ...base, sprime: { engine: true, weights: false } })
    state.config.backend = 'cuda'
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    const select = screen.getByLabelText('分轨模型') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'sprime-v2' } })
    const load = await screen.findByRole('button', { name: '导入权重' })
    expect(state.config.backend).toBe('auto')
    expect(screen.getByText('≤ 500 ms')).toBeTruthy()
    expect(screen.getByText('Vulkan 独显')).toBeTruthy()
    expect(screen.queryByText('NVIDIA CUDA')).toBeNull()
    const test = screen.getByRole('button', { name: '运行性能测试' }) as HTMLButtonElement
    expect(test.disabled).toBe(false)
    expect(screen.getByText(/自动下载并校验 S′ v2/)).toBeTruthy()
    expect((screen.getByRole('button', { name: '试听来源' }) as HTMLButtonElement).disabled).toBe(false)
    vi.mocked(api.capabilities).mockResolvedValue({ ...base, sprime: { engine: true, weights: true } })
    vi.mocked(api.importSprime).mockResolvedValue(true)
    fireEvent.click(load)
    await waitFor(() => expect(test.disabled).toBe(false))
    fireEvent.click(test)
    await screen.findByRole('button', { name: '取消' })
    expect(select.disabled).toBe(true)
  })
  it('starts automatic setup and retires the missing weights prompt after verification', async () => {
    state.config.model = 'sprime-v2'
    vi.mocked(api.capabilities).mockResolvedValue({ ...await api.capabilities(), sprime: { engine: true, weights: false } })
    vi.mocked(api.test).mockImplementation(async () => (state = { ...state, phase: 'waiting', message: '正在从 ModelScope 下载 S′ v2 权重 · 15%' }))
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByRole('button', { name: '导入权重' })
    fireEvent.click(screen.getByRole('button', { name: '运行性能测试' }))
    expect(await screen.findByText(/ModelScope.*15%/)).toBeTruthy()
    expect(api.importSprime).not.toHaveBeenCalled()
    act(() => notify({ ...state, phase: 'warming' }))
    act(() => notify({ ...state, phase: 'idle', message: '已停止' }))
    expect(screen.queryByRole('button', { name: '导入权重' })).toBeNull()
    expect((screen.getByRole('button', { name: '开始实时分轨' }) as HTMLButtonElement).disabled).toBe(false)
  })
  it('can check source routing before qualification with only the master audible', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    fireEvent.click(screen.getByRole('button', { name: '试听来源' }))
    const stop = await screen.findByRole('button', { name: '停止试听' })
    expect(screen.getByText('试听来源时，仅总输出生效')).toBeTruthy()
    expect((screen.getByRole('button', { name: '试听中' }) as HTMLButtonElement).disabled).toBe(true)
    act(() => levels({ vocals: 0, bass: 0, drums: 0, other: 0, left: .25, right: .25, reductionDb: 0 }))
    expect(screen.getByRole('meter', { name: '总输出左声道电平' }).getAttribute('aria-valuetext')).toBe('-12.0 dBFS')
    fireEvent.click(stop)
    expect((await screen.findByRole('button', { name: '开始实时分轨' }) as HTMLButtonElement).disabled).toBe(false)
    expect(api.start).not.toHaveBeenCalled()
    expect(api.test).not.toHaveBeenCalled()
  })
  it('keeps playback optional before and after a test and supports cancellation', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    const start = await screen.findByRole('button', { name: '开始实时分轨' }) as HTMLButtonElement
    await waitFor(() => expect(start.disabled).toBe(false))
    await waitFor(() => expect((screen.getByRole('button', { name: '运行性能测试' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: '运行性能测试' }))
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    await waitFor(() => expect(api.stop).toHaveBeenCalled())
    await act(async () => { state = { ...state, testStatus: 'passed', phase: 'idle' }; notify(state) })
    expect((screen.getByRole('button', { name: '开始实时分轨' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '开始实时分轨' }))
    await screen.findByRole('button', { name: '停止' })
    expect(api.start).toHaveBeenCalledOnce()
  })
  it('starts directly without a test or separate confirmation', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.getByText(/性能测试可选.*10 秒/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '开始实时分轨' }))
    await screen.findByRole('button', { name: '停止' })
    expect(api.start).toHaveBeenCalledOnce()
    expect(api.test).not.toHaveBeenCalled()
  })
  it('counts down during measurement and offers a direct start after a negative recommendation', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    fireEvent.click(screen.getByRole('button', { name: '运行性能测试' }))
    await screen.findByRole('button', { name: '取消' })
    expect(screen.queryByRole('progressbar')).toBeNull()
    const metrics = { passed: false, p99Ms: 200, maxMs: 310, inputDrops: 0, overflows: 0, clockErrors: 0, underruns: 1, latencyMs: 800, signalVerified: true }
    act(() => notify({ ...state, phase: 'testing', metrics, progress: .5 }))
    expect(screen.getByText('剩余 5 秒')).toBeTruthy()
    act(() => notify({ ...state, phase: 'idle', metrics, progress: 1, testStatus: 'notRecommended', message: '不推荐使用当前配置，仍可直接开始。' }))
    expect(screen.getByRole('status').textContent).toContain('不推荐')
    fireEvent.click(screen.getByRole('button', { name: '开始实时分轨' }))
    await screen.findByRole('button', { name: '停止' })
    expect(api.start).toHaveBeenCalledOnce()
    expect(api.test).toHaveBeenCalledOnce()
  })
  it('adjusts a strip independently and selects buffered playback', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.getAllByRole('slider')).toHaveLength(21)
    fireEvent.change(screen.getByRole('slider', {name:'鼓低频'}), {target:{value:'-6'}})
    await waitFor(() => expect(state.config.channels.drums.low).toBe(-6))
    expect(state.config.channels.vocals.low).toBe(0)
    fireEvent.click(screen.getByRole('button',{name:/缓冲播放/}))
    await waitFor(() => expect(state.config.profile).toBe('buffered'))
    expect((screen.getByRole('button',{name:'开始实时分轨'}) as HTMLButtonElement).disabled).toBe(false)
  })
  it('keeps the latest drag and switch changes while a mixer request is in flight', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    vi.mocked(api.mix).mockImplementationOnce(async input => {
      await held
      state = { ...state, config: { ...state.config, ...input } }
      notify(state)
    })
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    const pan = screen.getByRole('slider', { name: '贝斯声像' })
    const solo = screen.getByRole('button', { name: '鼓独奏' })
    fireEvent.change(pan, { target: { value: '-0.2' } })
    fireEvent.change(pan, { target: { value: '0.75' } })
    fireEvent.click(solo)
    expect(api.mix).toHaveBeenCalledOnce()
    await act(async () => notify(state))
    expect(pan.getAttribute('aria-valuetext')).toBe('右 75%')
    expect(solo.getAttribute('aria-pressed')).toBe('true')
    release()
    await waitFor(() => expect(api.mix).toHaveBeenCalledTimes(2))
    expect(state.config.channels.bass.pan).toBe(0.75)
    expect(state.config.channels.drums.solo).toBe(true)
  })
  it('refreshes devices after environment preparation without stopping or resetting the mixer', async () => {
    vi.mocked(api.capabilities).mockResolvedValueOnce({ supported: true, platform: 'win32', ready: false, baseReady: false, device: 'cpu', devices: [], error: '正在准备' })
    const view = render(<RealtimeSeparation recording={false} runtimeReady={false} onToast={onToast} />)
    await screen.findByText('正在准备')
    fireEvent.click(screen.getByRole('button', { name: '鼓静音' }))
    view.rerender(<RealtimeSeparation recording={false} runtimeReady onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(api.capabilities).toHaveBeenCalledTimes(2)
    expect(api.stop).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '鼓静音' }).getAttribute('aria-pressed')).toBe('true')
  })
  it('keeps routes, preview and S′ available before the Base environment is ready', async () => {
    vi.mocked(api.capabilities).mockResolvedValue({ ...await api.capabilities(), baseReady: false, sprime: { engine: true, weights: true } })
    render(<RealtimeSeparation recording={false} runtimeReady={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.getByDisplayValue('Speaker')).toBeTruthy()
    const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
    expect(button('试听来源').disabled).toBe(false)
    expect(button('开始实时分轨').disabled).toBe(true)
    expect(screen.getByText(/Base 分轨环境尚未就绪/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('分轨模型'), { target: { value: 'sprime-v2' } })
    await waitFor(() => expect(button('开始实时分轨').disabled).toBe(false))
    expect(button('运行性能测试').disabled).toBe(false)
    expect(screen.queryByText(/Base 分轨环境尚未就绪/)).toBeNull()
  })
  it('keeps playing and reports repeated output underruns without a stop countdown', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    act(() => notify({ ...state, phase: 'running', metrics: {
      passed: false, p99Ms: 80, maxMs: 90, latencyMs: 500, signalVerified: true,
      inputDrops: 0, underruns: 12, deviceUnderruns: 6, overflows: 0, clockErrors: 0
    } }))
    expect(screen.getByText(/12 次输出欠载.*播放设备欠载 6 次.*播放继续/)).toBeTruthy()
    expect(screen.queryByText(/会停止本次播放/)).toBeNull()
    expect(api.stop).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(api.stop).toHaveBeenCalledOnce())
  })
  it('shows live peak levels by stem and clears the meters when playback stops', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    await act(async () => {
      notify({ ...state, phase: 'running', metrics: {
        levels: { vocals: 0.5, bass: 0.1 }, passed: true, p99Ms: 80, maxMs: 90, latencyMs: 500, currentLatencyMs: 440,
        signalVerified: true, inputDrops: 0, underruns: 0, overflows: 0, clockErrors: 0
      } })
    })
    expect(screen.getByRole('meter', { name: '人声电平' }).getAttribute('aria-valuetext')).toBe('-6 dBFS')
    expect(screen.getByRole('meter', { name: '贝斯电平' }).getAttribute('aria-valuetext')).toBe('-20 dBFS')
    expect(screen.getByText('当前约 440 ms')).toBeTruthy()
    act(() => levels({ vocals: 1.25, bass: 0, drums: 0.5, other: 0.01, left: .5, right: .25, reductionDb: 2.7 }))
    expect(screen.getByRole('meter', { name: '人声电平' }).getAttribute('aria-valuetext')).toBe('+1.9 dBFS')
    expect(screen.getByRole('meter', { name: '鼓电平' }).getAttribute('aria-valuetext')).toBe('-6 dBFS')
    expect(screen.getByRole('meter', { name: '总输出左声道电平' }).getAttribute('aria-valuetext')).toBe('-6.0 dBFS')
    expect(screen.getByRole('meter', { name: '总输出右声道电平' }).getAttribute('aria-valuetext')).toBe('-12.0 dBFS')
    expect(screen.getByRole('meter', { name: '限幅衰减' }).getAttribute('aria-valuetext')).toBe('2.7 dB')
    expect(api.mix).not.toHaveBeenCalled()
    await act(async () => notify(state))
    expect(screen.getByRole('meter', { name: '人声电平' }).getAttribute('aria-valuetext')).toBe('−∞ dBFS')
    expect(screen.getByRole('meter', { name: '限幅衰减' }).getAttribute('aria-valuetext')).toBe('0.0 dB')
    expect(unsubscribeLevels).toHaveBeenCalledOnce()
  })
  it('compares original audio at the master and keeps mix edits across stops and route changes', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
    const fader = screen.getByRole('slider', { name: '总输出音量' }) as HTMLInputElement
    expect(button('对比原声').disabled).toBe(true)
    fireEvent.change(fader, { target: { value: '-5.5' } })
    fireEvent.click(button('人声独奏'))
    await waitFor(() => expect(state.config.channels.vocals.solo).toBe(true))
    act(() => notify({ ...state, phase: 'running' }))
    fireEvent.click(button('对比原声'))
    expect(screen.getByText(/正在听原声/)).toBeTruthy()
    fireEvent.click(button('鼓静音'))
    fireEvent.click(button('总输出静音'))
    expect(screen.getByText('总输出已静音')).toBeTruthy()
    await waitFor(() => expect(api.mix).toHaveBeenLastCalledWith(expect.objectContaining({
      original: true, master: { gain: -5.5, mute: true }
    })))
    fireEvent.click(button('返回混音'))
    fireEvent.click(button('重置总输出'))
    expect(button('鼓静音').getAttribute('aria-pressed')).toBe('true')
    expect(fader.value).toBe('0')
    fireEvent.click(button('撤销重置'))
    expect(fader.value).toBe('-5.5')
    fireEvent.click(button('对比原声'))
    act(() => notify({ ...state, phase: 'idle' }))
    await waitFor(() => expect(button('对比原声').disabled).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: /缓冲播放/ }))
    await waitFor(() => expect(state.config.profile).toBe('buffered'))
    expect(state.config.master).toEqual({ gain: -5.5, mute: true })
    expect(state.config.channels.vocals.solo).toBe(true)
    expect(api.mix).toHaveBeenLastCalledWith(expect.objectContaining({ original: false }))
  })
  it('coalesces a drag, sends its last value on release and ignores older session snapshots', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    const input = await screen.findByRole('slider', { name: '人声音量' }) as HTMLInputElement
    const stale = state
    await act(async () => {
      for (let i = 1; i <= 25; i++) {
        fireEvent.change(input, { target: { value: String(-i / 2) } })
        await Promise.resolve()
      }
      fireEvent.pointerUp(input)
    })
    expect(api.mix).toHaveBeenCalledTimes(2)
    expect(state.config.channels.vocals.gain).toBe(-12.5)
    act(() => notify({ ...stale, phase: 'running' }))
    expect(input.value).toBe('-12.5')
    fireEvent.doubleClick(input)
    await waitFor(() => expect(state.config.channels.vocals.gain).toBe(0))
  })
  it('shows suppressed tracks and clears solo without losing mutes or individual settings', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    const knob = await screen.findByRole('slider', { name: '贝斯高频' })
    fireEvent.change(knob, { target: { value: '2.5' } })
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    click('鼓独奏')
    click('鼓静音')
    expect(screen.getByText('独奏轨均已静音')).toBeTruthy()
    expect(screen.getAllByText('未独奏')).toHaveLength(3)
    click('人声独奏')
    expect(screen.queryByText('独奏轨均已静音')).toBeNull()
    click('清除独奏')
    await waitFor(() => expect(state.config.channels.drums).toMatchObject({ mute: true, solo: false }))
    expect(state.config.channels.vocals.solo).toBe(false)
    click('重置鼓轨')
    expect(knob.getAttribute('aria-valuetext')).toBe('+2.5 dB')
    click('撤销重置')
    expect(screen.getByRole('button', { name: '鼓静音' }).getAttribute('aria-pressed')).toBe('true')
    click('重置全部')
    expect(knob.getAttribute('aria-valuetext')).toBe('0 dB')
    click('撤销重置')
    expect(knob.getAttribute('aria-valuetext')).toBe('+2.5 dB')
    fireEvent.keyDown(knob, { key: '0' })
    await waitFor(() => expect(state.config.channels.bass.high).toBe(0))
  })
  it('restores the last acknowledged control on failure and sends queued edits before teardown', async () => {
    vi.mocked(api.mix).mockRejectedValueOnce(new Error('调节失败'))
    const view = render(<RealtimeSeparation recording={false} onToast={onToast} />)
    const knob = await screen.findByRole('slider', { name: '其他声像' }) as HTMLInputElement
    fireEvent.change(knob, { target: { value: '0.5' } })
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Error: 调节失败'))
    expect(knob.value).toBe('0')
    fireEvent.change(knob, { target: { value: '-0.5' } })
    fireEvent.change(knob, { target: { value: '-0.8' } })
    view.unmount()
    expect(state.config.channels.other.pan).toBe(-0.8)
    expect(vi.mocked(api.mix).mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(api.stop).mock.invocationCallOrder[0]!)
  })
  it('blocks recording conflicts and releases the session when unmounted', async () => {
    const view = render(<RealtimeSeparation recording onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect((screen.getByRole('button', { name: '运行性能测试' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '开始实时分轨' }) as HTMLButtonElement).disabled).toBe(true)
    view.unmount()
    expect(api.stop).toHaveBeenCalledOnce()
  })
})
