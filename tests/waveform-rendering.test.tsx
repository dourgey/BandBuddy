// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Waveform } from '../src/renderer/src/components/Waveform.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'
const waves = vi.hoisted(() => ({ create: vi.fn(), setOptions: vi.fn(), setScrollTime: vi.fn(), destroy: vi.fn() }))
vi.mock('wavesurfer.js', () => ({ default: { create: waves.create } }))
beforeEach(() => {
  vi.clearAllMocks()
  waves.create.mockReturnValue({ setOptions: waves.setOptions, once: (_event: string, ready: () => void) => ready(), setScrollTime: waves.setScrollTime, destroy: waves.destroy })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} } as unknown as CanvasRenderingContext2D)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ min: [-1, -2], max: [1, 2] }) })))
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); usePlayerStore.getState().setCurrentMs(0) })
describe('waveform rendering', () => {
  const base = { stemType: 'vocals' as const, peaksUrl: 'static-track', color: '#112233', durationMs: 10000, loopStartMs: null, loopEndMs: null, zoom: 1, scroll: 0, onSeek: vi.fn(), onRange: vi.fn(), onViewChange: vi.fn() }

  it('uses only the shared playhead inside the mixer and no recording canvas for ordinary tracks', async () => {
    const subscribe = vi.spyOn(usePlayerStore, 'subscribe')
    const { container, rerender } = render(<div className="track-list"><Waveform {...base} /></div>)
    await waitFor(() => expect(waves.create).toHaveBeenCalledOnce())
    act(() => usePlayerStore.getState().setCurrentMs(2700))
    rerender(<div className="track-list"><Waveform {...base} zoom={3} /></div>)
    expect(subscribe).not.toHaveBeenCalled()
    expect(container.querySelector('.live-waveform')).toBeNull()
    expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled()
  })

  it('ignores late ready events when switching tracks and reuses completed peak data', async () => {
    const callbacks: Array<() => void> = []
    waves.create.mockReturnValue({ setOptions: waves.setOptions, once: (_event: string, ready: () => void) => callbacks.push(ready), setScrollTime: waves.setScrollTime, destroy: waves.destroy })
    const props = { ...base, peaksUrl: 'track-one', zoom: 2, scroll: 1 }
    const { rerender } = render(<Waveform {...props} />)
    await waitFor(() => expect(callbacks).toHaveLength(1))
    rerender(<Waveform {...props} peaksUrl="track-two" />)
    await waitFor(() => expect(callbacks).toHaveLength(2))
    callbacks[0]!()
    expect(waves.setScrollTime).not.toHaveBeenCalled()
    callbacks[1]!()
    expect(waves.setScrollTime).toHaveBeenCalledExactlyOnceWith(5)
    rerender(<Waveform {...props} />)
    await waitFor(() => expect(callbacks).toHaveLength(3))
    expect(waves.destroy).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('coalesces resize and zoom updates and keeps the complete time axis on long tracks', async () => {
    const observe = vi.fn()
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe = observe
      disconnect() {}
    })
    const props = { ...base, peaksUrl: 'long-track', durationMs: 1200000 }
    const { container, rerender } = render(<Waveform {...props} />)
    const viewport = container.querySelector('.waveform')!
    Object.defineProperty(viewport, 'clientWidth', { value: 600 })
    await waitFor(() => expect(waves.create).toHaveBeenCalledOnce())
    expect(waves.create.mock.calls[0]![0].minPxPerSec).toBe(0.5)
    resize()
    expect(waves.setOptions).not.toHaveBeenCalled()
    rerender(<Waveform {...props} zoom={2} scroll={0.5} />)
    resize()
    rerender(<Waveform {...props} zoom={2} scroll={1} />)
    expect(waves.setOptions).toHaveBeenCalledExactlyOnceWith({ height: 1, minPxPerSec: 1 })
    expect(waves.setScrollTime.mock.calls).toEqual([[0], [300], [600]])
    expect(observe).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps a completed recording canvas out of the measured layout when peaks arrive after stop', async () => {
    let resize!: () => void
    const observe = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe = observe
      disconnect() {}
    })
    const props = { ...base, stemType: 'recording' as const, recordingRange: { startMs: 2500, endMs: 6000 } }
    const { container, rerender } = render(<Waveform {...props} peaksUrl={null} />)
    const viewport = container.querySelector<HTMLElement>('.waveform')!
    expect(viewport.querySelector('.waveform-placeholder')).toBeNull()
    const clip = viewport.querySelector<HTMLElement>('.recording-clip')!
    expect(clip.style.left).toBe('25%')
    expect(clip.style.width).toBe('35%')
    let height = 62
    Object.defineProperty(viewport, 'clientHeight', { get: () => height })
    rerender(<Waveform {...props} peaksUrl="recording-late-peaks" />)
    await waitFor(() => expect(waves.create).toHaveBeenCalledOnce())
    expect(observe).toHaveBeenCalledExactlyOnceWith(viewport)
    const layer = waves.create.mock.calls[0]![0].container as HTMLElement
    expect(layer.parentElement).toBe(viewport)
    expect(layer.style.position).toBe('absolute')
    expect(layer.style.contain).toBe('strict')
    expect(waves.create.mock.calls[0]![0].height).toBe(62)
    for (let frame = 0; frame < 60; frame++) resize()
    expect(waves.setOptions).not.toHaveBeenCalled()
    height = 80
    resize()
    resize()
    expect(waves.setOptions).toHaveBeenCalledExactlyOnceWith({ height, minPxPerSec: 0.1 })
    expect(viewport.querySelector('.recording-clip')).toBe(clip)
  })

  it('retains the saved region when a waveform cannot be read and clips it to the visible time axis', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('peaks unavailable'))
    const props = { ...base, stemType: 'recording' as const, peaksUrl: 'failed-recording', recordingRange: { startMs: 1250, endMs: 5000 }, zoom: 2, scroll: 0.5 }
    const { container, findByText, rerender } = render(<Waveform {...props} />)
    expect(await findByText('波形加载失败')).toBeTruthy()
    const clip = container.querySelector<HTMLElement>('.recording-clip')!
    expect(clip.style.left).toBe('0%')
    expect(clip.style.width).toBe('50%')
    expect(container.querySelector('.waveform-placeholder')).toBeNull()
    rerender(<Waveform {...props} scroll={1} />)
    expect(container.querySelector('.recording-clip')).toBeNull()
  })

  it('draws only stronger peaks in a column, clearing each session and releasing its canvas on stop', () => {
    const stroke = vi.fn(), lineTo = vi.fn()
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({ setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo, stroke } as unknown as CanvasRenderingContext2D)
    const props = { ...base, stemType: 'recording' as const, peaksUrl: null }
    const live = (peak: number, sessionId = 'first') => ({ active: true, sessionId, meter: { peak: [peak], rms: [0], clipped: false, sourcePositionMs: 500, recording: true } })
    const { container, rerender } = render(<Waveform {...props} live={live(0.5)} />)
    rerender(<Waveform {...props} live={live(0.1)} />)
    expect(stroke).toHaveBeenCalledOnce()
    rerender(<Waveform {...props} live={live(0.8)} />)
    expect(lineTo).toHaveBeenCalledTimes(2)
    rerender(<Waveform {...props} live={live(0, 'second')} />)
    expect(lineTo).toHaveBeenCalledTimes(2)
    rerender(<Waveform {...props} />)
    expect(container.querySelector('.live-waveform')).toBeNull()
  })

  it('updates appearance without rebuilding decoded peaks and moves the playhead at full precision', async () => {
    const props = { ...base, peaksUrl: 'render-theme' }
    const { container, rerender } = render(<Waveform {...props} />)
    await waitFor(() => expect(waves.create).toHaveBeenCalledOnce())
    rerender(<Waveform {...props} color="#aabbcc" />)
    expect(waves.setOptions).toHaveBeenCalledWith({ waveColor: '#aabbcc78', progressColor: '#aabbcc78' })
    expect(waves.create).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledOnce()
    act(() => usePlayerStore.getState().setCurrentMs(1234.5))
    expect(Number.parseFloat((container.querySelector('.wave-cursor') as HTMLElement).style.left)).toBeCloseTo(12.345)
    expect(waves.create).toHaveBeenCalledOnce()
  })
})
