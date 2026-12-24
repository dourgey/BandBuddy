// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, SongDetail } from '@shared/domain.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'
import { useSongLoading } from '../src/renderer/src/use-song-loading.js'
import type { MultiTrackAudioEngine } from '../src/renderer/src/audio-engine.js'

afterEach(() => {
  cleanup()
  usePlayerStore.getState().unload()
  vi.unstubAllGlobals()
})

describe('practice segment resume', () => {
  it.each([
    { autoPlay: true, positionMs: 2900, expected: 1200 },
    { autoPlay: false, positionMs: 2900, expected: 2900 },
    { autoPlay: false, positionMs: 7000, expected: 1200 }
  ])('loads the same position in the timeline and store for $positionMs ms with autoplay=$autoPlay', async ({ autoPlay, positionMs, expected }) => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const segment = {
      id: 'segment-one', name: '间奏', stem: 'vocals' as const, note: '', startMs: 1200, endMs: 3600,
      playbackRate: .75, pitchSemitones: 0, listen: 'guide' as const, guitarSplitEnabled: false, vocalSplitEnabled: false
    }
    song.practice = {
      ...song.practice, positionMs, loopStartMs: segment.startMs, loopEndMs: segment.endMs, loopEnabled: true,
      playbackRate: segment.playbackRate, selectedSegmentId: segment.id, segments: [segment]
    }
    vi.stubGlobal('bandbuddy', { library: { get: async () => song } })
    const load = vi.fn(async (_song: SongDetail) => {})
    const play = vi.fn(async () => true)
    const { result } = renderHook(() => useSongLoading({
      engine: { load, applyPractice: vi.fn() } as unknown as MultiTrackAudioEngine,
      save: async () => {}, settings: async () => ({ audioOutputDeviceId: '', latencyMode: 'balanced' } as AppSettings),
      pause: vi.fn(), play, onLoaded: vi.fn(), onTasks: vi.fn(), onError: vi.fn()
    }))
    await act(() => result.current.openSong(song.id, autoPlay))
    expect(load.mock.calls[0]?.[0].practice.positionMs).toBe(expected)
    expect(usePlayerStore.getState().currentMs).toBe(expected)
    expect(play).toHaveBeenCalledTimes(autoPlay ? 1 : 0)
    expect(song.practice.positionMs).toBe(positionMs)
  })
})
