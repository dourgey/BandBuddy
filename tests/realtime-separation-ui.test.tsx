// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RealtimeSeparation from '../src/renderer/src/pages/RealtimeSeparation.js'
import { DEFAULT_REALTIME_CONFIG, type RealtimeLevels, type RealtimeState, type RealtimeSeparationApi } from '../packages/shared/src/realtime-separation.js'
import type { BandBuddyApi } from '../packages/shared/src/bridge.js'

let state: RealtimeState, api: RealtimeSeparationApi, notify: (state: RealtimeState) => void
let levels: ((values: RealtimeLevels) => void) | undefined
const unsubscribeLevels = vi.fn()
const onToast = vi.fn()
beforeEach(() => {
  levels = undefined
  state = { phase: 'idle', config: { ...DEFAULT_REALTIME_CONFIG, model: 'sprime-v2', source: 'virtual', output: 'speaker' }, testStatus: 'untested', message: '可直接开始', progress: 0, metrics: null, lastTest: null }
  api = {
    state: vi.fn(async () => state), capabilities: vi.fn(async () => ({ supported: true, platform: 'win32', ready: true, baseReady: false, sprime: { engine: true, weights: true }, device: 'cuda', devices: [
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
    onLevels: callback => {
      levels = callback
      return () => { levels = undefined; unsubscribeLevels() }
    }
  }
  window.bandbuddy = { realtimeSeparation: api } as BandBuddyApi
})
afterEach(() => { cleanup(); vi.clearAllMocks() })
async function emitLevels(packet: RealtimeLevels): Promise<void> {
  // The status button may render before the meter's subscription effect runs.
  await waitFor(() => expect(levels).toBeDefined())
  act(() => levels!(packet))
}
describe('realtime page', () => {
  it('exposes only device selectors and the four Stream tracks, ignoring hidden six-stem solos', async () => {
    state.config.channels = {
      ...state.config.channels, guitar: { ...state.config.channels.guitar, solo: true }
    }
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.getAllByRole('combobox')).toHaveLength(2)
    expect(screen.getByRole('combobox', { name: '音频来源' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '输出设备' })).toBeTruthy()
    expect(screen.queryByLabelText(/分轨模型|采样率|计算后端/)).toBeNull()
    expect(screen.queryByText(/HTDemucs|SubRoFormer Base|高级音频设置|音频路由帮助|导入权重|进入军火库/)).toBeNull()
    expect(screen.getByRole('heading', { name: '四轨调音台' })).toBeTruthy()
    expect(screen.queryByRole('slider', { name: /吉他音量|钢琴音量/ })).toBeNull()
    expect(screen.queryByText('未独奏')).toBeNull()
    expect((screen.getByRole('button', { name: '清除独奏' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.importSprime).not.toHaveBeenCalled()
  })

  it('keeps all four performance profiles on Stream, automatic compute and 48 kHz', async () => {
    // A stale snapshot from an older desktop session must not leak its model
    // or manual device settings back into any new configuration.
    state.config = { ...state.config, model: 'demucs', backend: 'cpu', rate: 44100 }
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    const profiles = screen.getByRole('group', { name: '性能档位' })
    expect(within(profiles).getAllByRole('button')).toHaveLength(4)
    for (const [label, profile] of [[/低延迟/, 'lowLatency'], [/均衡/, 'balanced'], [/缓冲播放/, 'buffered'], [/流畅/, 'smooth']] as const) {
      const button = within(profiles).getByRole('button', { name: label })
      fireEvent.click(button)
      await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))
      expect(api.configure).toHaveBeenLastCalledWith(expect.objectContaining({
        profile, model: 'sprime-v2', backend: 'auto', rate: 48000
      }))
    }
  })

  it('refreshes the device list and prevents feeding the source endpoint into itself', async () => {
    const caps = await api.capabilities()
    vi.mocked(api.capabilities).mockClear()
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    const output = screen.getByRole('combobox', { name: '输出设备' })
    expect(within(output).queryByRole('option', { name: 'Virtual' })).toBeNull()
    vi.mocked(api.capabilities).mockResolvedValue({ ...caps, devices: [
      ...caps.devices, { id: 'second', name: 'Second', input: true, output: true, kind: 'loopback' }
    ] })
    fireEvent.click(screen.getByRole('button', { name: '刷新设备' }))
    await within(output).findByRole('option', { name: 'Second' })
    expect(api.capabilities).toHaveBeenCalledTimes(2)
    fireEvent.change(output, { target: { value: 'second' } })
    await waitFor(() => expect(state.config.output).toBe('second'))
    fireEvent.change(screen.getByRole('combobox', { name: '音频来源' }), { target: { value: 'second' } })
    await waitFor(() => expect(state.config).toMatchObject({ source: 'second', output: '' }))
    expect(within(output).queryByRole('option', { name: 'Second' })).toBeNull()
    expect((screen.getByRole('button', { name: '开始实时分轨' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.start).not.toHaveBeenCalled()
  })

  it.each([['win32', 'driver'], ['darwin', 'macDriver']])('opens virtual-device setup for %s without starting a test', async (platform, target) => {
    vi.mocked(api.capabilities).mockResolvedValue({ ...await api.capabilities(), platform })
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    fireEvent.click(screen.getByRole('button', { name: '获取虚拟音频设备' }))
    expect(api.openSetup).toHaveBeenCalledWith(target)
    expect(api.test).not.toHaveBeenCalled()
  })

  it('keeps test instructions in a dismissible dialog', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '性能测试说明' }))
    const dialog = await screen.findByRole('dialog', { name: '性能测试说明' })
    expect(dialog.textContent).toMatch(/10\s*秒/)
    expect(dialog.textContent).toContain('测试可跳过')
    expect(dialog.textContent).toContain('调低音量')
    expect(api.test).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '知道了' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('can check source routing before qualification with only the master audible', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    fireEvent.click(screen.getByRole('button', { name: '试听来源' }))
    const stop = await screen.findByRole('button', { name: '停止试听' })
    expect(screen.getByText('来源试听中')).toBeTruthy()
    expect((screen.getByRole('button', { name: '试听中' }) as HTMLButtonElement).disabled).toBe(true)
    await emitLevels({ vocals: 0, bass: 0, drums: 0, other: 0, left: .25, right: .25, reductionDb: 0 })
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
    expect(screen.queryByText(/性能测试可选.*10 秒/)).toBeNull()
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
    expect(screen.getByRole('status').textContent).toBe('负载偏高')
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
    vi.mocked(api.capabilities).mockResolvedValueOnce({ supported: true, platform: 'win32', ready: false, baseReady: false, demucsReady: false, device: 'cpu', devices: [], error: '正在准备' })
    const view = render(<RealtimeSeparation recording={false} runtimeReady={false} onToast={onToast} />)
    await screen.findByText('正在准备')
    fireEvent.click(screen.getByRole('button', { name: '鼓静音' }))
    view.rerender(<RealtimeSeparation recording={false} runtimeReady onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(api.capabilities).toHaveBeenCalledTimes(2)
    expect(api.stop).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '鼓静音' }).getAttribute('aria-pressed')).toBe('true')
  })
  it('allows source preview but blocks separation when the Stream engine is missing, even if Base is ready', async () => {
    vi.mocked(api.capabilities).mockResolvedValue({ ...await api.capabilities(), baseReady: true, sprime: { engine: false, weights: false } })
    render(<RealtimeSeparation recording={false} runtimeReady={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.getByDisplayValue('Speaker')).toBeTruthy()
    const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
    expect(button('试听来源').disabled).toBe(false)
    expect(button('开始实时分轨').disabled).toBe(true)
    expect(button('运行性能测试').disabled).toBe(true)
    expect(screen.queryByLabelText('分轨模型')).toBeNull()
    fireEvent.click(button('试听来源'))
    await screen.findByRole('button', { name: '停止试听' })
    expect(api.monitor).toHaveBeenCalledOnce()
    expect(api.start).not.toHaveBeenCalled()
  })
  it.each(['start', 'test'] as const)('lets %s prepare missing Stream weights automatically without offering manual import', async method => {
    vi.mocked(api.capabilities).mockResolvedValue({ ...await api.capabilities(), baseReady: false, sprime: { engine: true, weights: false } })
    vi.mocked(api[method]).mockImplementation(async () => (state = { ...state, phase: 'waiting', message: '正在准备模型' }))
    render(<RealtimeSeparation recording={false} runtimeReady={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    expect(screen.queryByRole('button', { name: /导入权重/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: method === 'test' ? '运行性能测试' : '开始实时分轨' }))
    const cancel = await screen.findByRole('button', { name: '取消' })
    expect(api[method]).toHaveBeenCalledOnce()
    expect(api.importSprime).not.toHaveBeenCalled()
    fireEvent.click(cancel)
    await screen.findByRole('button', { name: '开始实时分轨' })
    expect(api.stop).toHaveBeenCalledOnce()
  })
  it('keeps playing and reports repeated output underruns without a stop countdown', async () => {
    render(<RealtimeSeparation recording={false} onToast={onToast} />)
    await screen.findByDisplayValue('Virtual')
    act(() => notify({ ...state, phase: 'running', metrics: {
      passed: false, p99Ms: 80, maxMs: 90, latencyMs: 500, signalVerified: true,
      inputDrops: 4, underruns: 12, deviceUnderruns: 6, overflows: 3, lateFrames: 120, currentLatencyMs: 2500, clockErrors: 0
    } }))
    expect(screen.getByText('12 / 7')).toBeTruthy()
    expect(screen.queryByText(/次输出欠载|播放设备欠载|丢包或缓冲溢出|跳过 120 帧|当前延迟超过本档建议值|会停止本次播放/)).toBeNull()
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
    expect(screen.getByText('440 ms')).toBeTruthy()
    await emitLevels({ vocals: 1.25, bass: 0, drums: 0.5, other: 0.01, left: .5, right: .25, reductionDb: 2.7 })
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
    expect(screen.getByText('原声对比中')).toBeTruthy()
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
