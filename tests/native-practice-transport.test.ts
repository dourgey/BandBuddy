// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeAudioState } from '../packages/shared/src/native-audio.js'
import { MultiTrackAudioEngine } from '../src/renderer/src/audio-engine.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { subscribeTrackLevel } from '../src/renderer/src/track-levels.js'

const state: NativeAudioState = {
  positionMs: 4000, playing: true, ended: false, generation: 1, countInRemaining: 0,
  underruns: 0, error: '', sampleRate: 44100
}
function setup() {
  const callbacks: Array<(state: NativeAudioState) => void> = []
  const nativeAudio = {
    enabled: async () => true,
    load: vi.fn(async () => {}), refresh: vi.fn(async () => {}),
    play: vi.fn(async () => {}), pause: vi.fn(async () => {}), seek: vi.fn(async () => {}),
    unload: vi.fn(async () => {}), update: vi.fn(async () => {}),
    onState(callback: (state: NativeAudioState) => void) { callbacks.push(callback); return () => {} }
  }
  vi.stubGlobal('bandbuddy', { nativeAudio })
  const engine = new MultiTrackAudioEngine({ nativeTransport: true })
  const time = vi.fn(), ended = vi.fn()
  engine.onTime(time)
  engine.onEnded(ended)
  return { engine, nativeAudio, callbacks, time, ended }
}

afterEach(() => vi.unstubAllGlobals())

describe('native practice transport', () => {
  it('publishes measured peaks and reports unavailable levels on older hosts', async () => {
    const { engine, callbacks } = setup()
    const level = vi.fn(), stop = subscribeTrackLevel('vocals', level)
    try {
      await engine.load(fixtureDetail(fixtureSongs[0]!))
      callbacks[0]!(state)
      expect(level).toHaveBeenLastCalledWith(null)
      callbacks[0]!({ ...state, trackPeaks: { vocals: .23 } })
      expect(level).toHaveBeenLastCalledWith(.23)
      callbacks[0]!({ ...state, countInRemaining: 2, trackPeaks: { vocals: .7 } })
      expect(level).toHaveBeenLastCalledWith(0)
    } finally { stop(); engine.destroy() }
  })

  it('does not display the final timestamp again after an end event and rewinds before replay', async () => {
    const { engine, nativeAudio, callbacks, time, ended } = setup()
    try {
      await engine.load(fixtureDetail(fixtureSongs[0]!))
      for (let i = 0; i < 3; i++) callbacks[0]!({ ...state, ended: true, playing: false })
      expect(time).toHaveBeenLastCalledWith(0)
      expect(ended).toHaveBeenCalledOnce()
      await expect(engine.play()).resolves.toBe(true)
      expect(nativeAudio.seek).toHaveBeenCalledWith(0)
      expect(nativeAudio.seek).toHaveBeenCalledBefore(nativeAudio.play)
    } finally { engine.destroy() }
  })

  it('ignores a previous song’s delayed refresh, play response and meter events', async () => {
    const { engine, nativeAudio, callbacks, time } = setup()
    let finish!: () => void
    const delayed = new Promise<void>(resolve => { finish = resolve })
    const old = fixtureDetail(fixtureSongs[0]!), next = fixtureDetail(fixtureSongs[1]!)
    try {
      await engine.load(old)
      nativeAudio.play.mockReturnValueOnce(delayed)
      nativeAudio.refresh.mockReturnValueOnce(delayed)
      const playing = engine.play(), refreshing = engine.updateStemSources(old)
      await engine.load(next)
      callbacks[0]!(state)
      expect(time).not.toHaveBeenCalled()
      finish()
      await expect(playing).resolves.toBe(false)
      await expect(refreshing).resolves.toBe(false)
      engine.applyPractice(old.practice)
      expect(nativeAudio.update).not.toHaveBeenCalled()
      engine.applyPractice(next.practice)
      expect(nativeAudio.update).toHaveBeenCalledWith(next.practice)
    } finally { engine.destroy() }
  })
})
