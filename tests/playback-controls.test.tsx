// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/renderer/src/App.js'
import { VideoPlayer } from '../src/renderer/src/components/VideoPlayer.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { installFixtureBridge } from '../src/renderer/src/mock-bridge.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'
import { createDefaultRecordingTrackState, type JobRecord } from '../packages/shared/src/domain.js'

const audio = vi.hoisted(() => ({
  play: vi.fn(async () => true), pause: vi.fn(), seek: vi.fn(), applyPractice: vi.fn(),
  load: vi.fn(async () => undefined), destroy: vi.fn(), onTime: vi.fn(), onLoop: vi.fn(), onEnded: vi.fn(), onError: vi.fn(),
  updateStemSources: vi.fn(async (): Promise<void> => undefined),
  setOutputDevice: vi.fn(async () => undefined), outputLatencySeconds: 0, availableOutputChannelPairs: 1
}))
vi.mock('../src/renderer/src/audio-engine.js', () => ({ MultiTrackAudioEngine: class { constructor() { return audio } } }))
vi.mock('../src/renderer/src/components/Waveform.js', () => ({ Waveform: () => <div className="waveform" /> }))

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'bandbuddy', { configurable: true, writable: true, value: undefined })
  installFixtureBridge()
  usePlayerStore.getState().loadSong(fixtureDetail(fixtureSongs[0]!))
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null })
})

afterEach(() => {
  cleanup()
  usePlayerStore.getState().unload()
  vi.restoreAllMocks()
})

async function openPractice(): Promise<QueryClient> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(<QueryClientProvider client={client}><App /></QueryClientProvider>)
  fireEvent.click(screen.getByRole('button', { name: '练习室' }))
  await screen.findByRole('button', { name: '设置 A 点' })
  return client
}

describe('practice transport interaction', () => {
  it('updates the cached song summary without asking the main process for the full library', async () => {
    const list = vi.spyOn(window.bandbuddy.library, 'list')
    const queue = vi.spyOn(window.bandbuddy.library, 'listPlaybackSongs')
    let onUpdate!: Parameters<typeof window.bandbuddy.library.onUpdated>[0]
    vi.spyOn(window.bandbuddy.library, 'onUpdated').mockImplementation(callback => {
      onUpdate = callback
      return () => undefined
    })
    const client = await openPractice()
    expect(queue).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '练习歌曲列表' }))
    await waitFor(() => expect(client.getQueryData(['practice-songs', false])).toBeDefined())
    const calls = list.mock.calls.length
    const song = { ...fixtureSongs[0]!, title: '已更新歌曲' }
    act(() => onUpdate({ kind: 'updated', songId: song.id, song }))
    expect(client.getQueryData(['practice-songs', false])).toContainEqual(song)
    expect(list).toHaveBeenCalledTimes(calls)
    expect(queue).toHaveBeenCalledOnce()
  })

  it('preloads a manually generated vocal pair, then enables it using the latest mix without resetting transport', async () => {
    const ready = fixtureDetail(fixtureSongs[0]!)
    for (const stem of ready.stems) if (['lead_vocals', 'backing_vocals'].includes(stem.type)) stem.refinementId = 'vocal-refinement'
    const missing = { ...ready, vocalSplitStatus: 'missing' as const, stems: ready.stems.filter(stem => !['lead_vocals', 'backing_vocals'].includes(stem.type)) }
    usePlayerStore.getState().loadSong(missing)
    let completed!: Parameters<typeof window.bandbuddy.library.onVocalSplitCompleted>[0]
    vi.spyOn(window.bandbuddy.library, 'onVocalSplitCompleted').mockImplementation(callback => { completed = callback; return () => undefined })
    vi.spyOn(window.bandbuddy.library, 'requestVocalSplit').mockResolvedValue('vocal-job')
    vi.spyOn(window.bandbuddy.library, 'get').mockResolvedValue(ready)
    await openPractice()
    const loads = audio.load.mock.calls.length
    const button = await screen.findByRole('button', { name: '人声分轨' })
    fireEvent.click(button)
    await waitFor(() => expect(window.bandbuddy.library.requestVocalSplit).toHaveBeenCalledExactlyOnceWith(ready.id))
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('combobox', { name: '人声输出通道' })).toBeTruthy()
    let finishPreload!: () => void
    audio.updateStemSources.mockImplementationOnce(() => new Promise<void>(resolve => { finishPreload = resolve }))
    act(() => completed({ songId: ready.id, baseSeparationId: ready.stems[0]!.separationId, refinementId: 'vocal-refinement', enableVocalSplitOnSuccess: true }))
    await waitFor(() => expect(audio.updateStemSources).toHaveBeenCalledOnce())
    expect(button.getAttribute('aria-pressed')).toBe('false')
    act(() => usePlayerStore.getState().patchTrack('vocals', { gainDb: -3, solo: true, outputChannelPair: 3 }))
    await act(async () => { finishPreload() })
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))
    expect(screen.queryByRole('combobox', { name: '人声输出通道' })).toBeNull()
    expect(screen.getByRole('combobox', { name: '主唱输出通道' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '和声输出通道' })).toBeTruthy()
    for (const type of ['lead_vocals', 'backing_vocals']) expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === type)).toMatchObject({ gainDb: -3, solo: true, outputChannelPair: 3 })
    fireEvent.click(button)
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('combobox', { name: '人声输出通道' })).toBeTruthy()
    expect(audio.load.mock.calls).toHaveLength(loads)
    expect(window.bandbuddy.library.requestVocalSplit).toHaveBeenCalledOnce()
  })

  it('leaves full vocals selected when an automatic background refinement completes', async () => {
    const ready = fixtureDetail(fixtureSongs[0]!)
    for (const stem of ready.stems) if (['lead_vocals', 'backing_vocals'].includes(stem.type)) stem.refinementId = 'auto-refinement'
    usePlayerStore.getState().loadSong({ ...ready, vocalSplitStatus: 'pending', stems: ready.stems.filter(stem => !['lead_vocals', 'backing_vocals'].includes(stem.type)) })
    let completed!: Parameters<typeof window.bandbuddy.library.onVocalSplitCompleted>[0]
    vi.spyOn(window.bandbuddy.library, 'onVocalSplitCompleted').mockImplementation(callback => { completed = callback; return () => undefined })
    vi.spyOn(window.bandbuddy.library, 'get').mockResolvedValue(ready)
    await openPractice()
    await screen.findByRole('button', { name: '人声分轨' })
    await act(async () => completed({ songId: ready.id, baseSeparationId: ready.stems[0]!.separationId, refinementId: 'auto-refinement', enableVocalSplitOnSuccess: false }))
    await waitFor(() => expect(screen.getByRole('button', { name: '人声分轨' }).hasAttribute('disabled')).toBe(false))
    expect(screen.getByRole('button', { name: '人声分轨' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('combobox', { name: '人声输出通道' })).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: '主唱输出通道' })).toBeNull()
  })

  it('keeps a retry pending while the task list replaces a previous failed attempt', async () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    usePlayerStore.getState().loadSong({ ...song, vocalSplitStatus: 'failed', stems: song.stems.filter(stem => !['lead_vocals', 'backing_vocals'].includes(stem.type)) })
    const failed: JobRecord = {
      id: 'previous-vocal-job', type: 'vocalSplit', songId: song.id, status: 'failed', phase: '上次失败',
      progress: 0, errorCode: 'VOCAL_MODEL_MISSING', createdAt: song.createdAt, startedAt: null, finishedAt: song.updatedAt
    }
    const pending: JobRecord = { ...failed, id: 'new-vocal-job', status: 'queued', phase: '等待细分主唱与和声', errorCode: null, finishedAt: null }
    const list = vi.spyOn(window.bandbuddy.tasks, 'list').mockResolvedValue([failed])
    let finishRefresh!: (jobs: JobRecord[]) => void
    vi.spyOn(window.bandbuddy.library, 'requestVocalSplit').mockImplementation(async () => {
      list.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve }))
      return pending.id
    })
    await openPractice()
    const button = await screen.findByRole('button', { name: '人声分轨' })
    fireEvent.click(button)
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'))
    expect(button.hasAttribute('disabled')).toBe(true)
    await act(async () => { finishRefresh([pending]) })
    await waitFor(() => expect(usePlayerStore.getState().song!.vocalSplitStatus).toBe('pending'))
    expect(button.hasAttribute('disabled')).toBe(true)
    fireEvent.click(button)
    expect(window.bandbuddy.library.requestVocalSplit).toHaveBeenCalledOnce()
  })

  it('keeps playback running when navigating between practice and library', async () => {
    await openPractice()
    act(() => { usePlayerStore.getState().setPlaying(true); usePlayerStore.getState().setCurrentMs(12345) })
    audio.pause.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '曲库', exact: true }))
    await screen.findByRole('textbox', { name: '搜索歌曲或艺术家' })
    expect(usePlayerStore.getState().playing).toBe(true)
    expect(usePlayerStore.getState().currentMs).toBe(12345)
    expect(audio.pause).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '练习室', exact: true }))
    await screen.findByRole('button', { name: '设置 A 点' })
    expect(usePlayerStore.getState().playing).toBe(true)
    expect(audio.pause).not.toHaveBeenCalled()
  })

  it('allows navigation while recording without stopping the recording', async () => {
    const state = await window.bandbuddy.recording.state()
    window.bandbuddy.recording.state = async () => ({ ...state, phase: 'recording', songId: fixtureSongs[0]!.id })
    const cancel = vi.spyOn(window.bandbuddy.recording, 'cancel')
    const stop = vi.spyOn(window.bandbuddy.recording, 'stop')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    render(<QueryClientProvider client={client}><App /></QueryClientProvider>)
    const navigation = screen.getByRole('button', { name: '练习室', exact: true }) as HTMLButtonElement
    await screen.findByRole('complementary', { name: '全局录音控制' })
    expect(navigation.disabled).toBe(false)
    fireEvent.click(navigation)
    expect(stop).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('cycles one button through A, B with automatic playback, and cancellation', async () => {
    await openPractice()
    act(() => usePlayerStore.getState().setCurrentMs(8000))
    fireEvent.click(screen.getByRole('button', { name: '设置 A 点' }))
    expect(usePlayerStore.getState().practice).toMatchObject({ loopStartMs: 8000, loopEndMs: null, loopEnabled: false })
    fireEvent.click(screen.getByRole('button', { name: '设置 B 点并开始循环' }))
    expect(audio.play).not.toHaveBeenCalled()
    expect(usePlayerStore.getState().practice?.loopEndMs).toBeNull()
    act(() => usePlayerStore.getState().setCurrentMs(15_000))
    fireEvent.click(screen.getByRole('button', { name: '设置 B 点并开始循环' }))
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(true))
    expect(usePlayerStore.getState().practice).toMatchObject({ loopStartMs: 8000, loopEndMs: 15_000, loopEnabled: true })
    expect(audio.seek).toHaveBeenLastCalledWith(8000)
    expect(audio.play).toHaveBeenLastCalledWith(0, expect.any(Function))
    expect(screen.getByRole('button', { name: '取消 A-B 循环' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '取消 A-B 循环' }))
    expect(usePlayerStore.getState().practice).toMatchObject({ loopStartMs: null, loopEndMs: null, loopEnabled: false })
    expect(usePlayerStore.getState().playing).toBe(true)
    expect(audio.play).toHaveBeenCalledOnce()
  })

  it('restarts a paused song at A only while the loop is enabled', async () => {
    await openPractice()
    act(() => {
      usePlayerStore.getState().patchPractice({ loopStartMs: 6000, loopEndMs: 12_000, loopEnabled: true, countInBeats: 4 })
      usePlayerStore.getState().setCurrentMs(9000)
    })
    fireEvent.click(screen.getByRole('button', { name: '跳回 A 点并播放' }))
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(true))
    expect(audio.seek).toHaveBeenLastCalledWith(6000)
    expect(audio.play).toHaveBeenLastCalledWith(0, expect.any(Function))
    act(() => {
      usePlayerStore.getState().patchPractice({ loopEnabled: false })
      usePlayerStore.getState().setPlaying(false)
    })
    fireEvent.click(screen.getByRole('button', { name: '跳回开头并播放' }))
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(true))
    expect(audio.seek).toHaveBeenLastCalledWith(0)
  })

  it('uses L for the three stages and Home for restart, without clearing a loop on fullscreen Escape', async () => {
    await openPractice()
    act(() => usePlayerStore.getState().setCurrentMs(3000))
    fireEvent.keyDown(window, { key: 'l', code: 'KeyL' })
    act(() => usePlayerStore.getState().setCurrentMs(6000))
    fireEvent.keyDown(window, { key: 'l', code: 'KeyL' })
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(true))
    fireEvent.keyDown(window, { key: 'Home' })
    expect(audio.seek).toHaveBeenLastCalledWith(3000)
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(usePlayerStore.getState().practice?.loopEnabled).toBe(true)
    fireEvent.keyDown(window, { key: 'l', code: 'KeyL' })
    expect(usePlayerStore.getState().practice?.loopEnabled).toBe(false)
  })

  it('keeps video songs in the same waveform layout and opens their picture separately', async () => {
    const song = { ...fixtureDetail(fixtureSongs[0]!), videoUrl: '/fixture-video.webm' }
    const getSong = window.bandbuddy.library.get.bind(window.bandbuddy.library)
    vi.spyOn(window.bandbuddy.library, 'get').mockImplementation(async (id) => id === song.id ? song : getSong(id))
    usePlayerStore.getState().loadSong(song)
    await openPractice()
    expect(document.querySelectorAll('video')).toHaveLength(0)
    await waitFor(() => expect(document.querySelectorAll('.waveform')).toHaveLength(6))
    for (const track of ['人声', '鼓组', '贝斯', '吉他', '钢琴', '其他']) {
      expect(screen.getByRole('button', { name: `${track}静音`, exact: true })).toBeTruthy()
    }
    fireEvent.click(screen.getByRole('button', { name: '人声静音' }))
    expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'vocals')?.muted).toBe(true)
    const child = { closed: false, close: vi.fn(), focus: vi.fn(), postMessage: vi.fn() }
    const popup = vi.spyOn(window, 'open').mockReturnValue(child as unknown as Window)
    fireEvent.click(screen.getByRole('button', { name: '打开视频窗口' }))
    expect(popup).toHaveBeenCalledWith(expect.stringContaining('video.html'), 'bandbuddy-video', expect.any(String))
  })
})

describe('fullscreen video controls', () => {
  it('uses the same playback, loop, seek and speed callbacks in fullscreen', async () => {
    const props = {
      src: '/fixture-video.webm', title: '现场', currentMs: 5000, durationMs: 60_000, playing: false,
      practice: fixtureDetail(fixtureSongs[0]!).practice, locked: false, outputLatencyMs: 0,
      onToggle: vi.fn(), onSeek: vi.fn(), onRestart: vi.fn(), onCycleLoop: vi.fn(), onRateChange: vi.fn()
    }
    const fullscreen = vi.fn(function (this: HTMLElement) {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: this })
      document.dispatchEvent(new Event('fullscreenchange'))
      return Promise.resolve()
    })
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', { configurable: true, value: fullscreen })
    render(<VideoPlayer {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '全屏播放视频' }))
    await screen.findByRole('button', { name: '退出视频全屏' })
    expect(fullscreen).toHaveBeenCalledOnce()
    const controls = within(document.querySelector('.video-fullscreen-controls') as HTMLElement)
    fireEvent.click(controls.getByRole('button', { name: '播放视频练习' }))
    fireEvent.click(controls.getByRole('button', { name: '跳回开头并播放' }))
    fireEvent.click(controls.getByRole('button', { name: '设置 A 点' }))
    fireEvent.change(controls.getByRole('slider', { name: '视频播放进度' }), { target: { value: '8000' } })
    fireEvent.change(controls.getByRole('slider', { name: '视频播放速度' }), { target: { value: '0.8' } })
    expect(props.onToggle).toHaveBeenCalledOnce()
    expect(props.onRestart).toHaveBeenCalledOnce()
    expect(props.onCycleLoop).toHaveBeenCalledOnce()
    expect(props.onSeek).toHaveBeenCalledWith(8000)
    expect(props.onRateChange).toHaveBeenCalledWith(0.8)
  })
})

it('M shortcut restores a track silenced at the gain floor', async () => {
  await openPractice()
  act(() => {
    usePlayerStore.getState().setSelectedStem('vocals')
    usePlayerStore.getState().patchTrack('vocals', { gainDb: -60, muted: false })
  })
  fireEvent.keyDown(window, { key: 'm', code: 'KeyM' })
  expect(usePlayerStore.getState().practice!.tracks.find(t => t.stemType === 'vocals')).toMatchObject({ gainDb: 0, muted: false })
})
it('adds tracks via M while preserving the original solos and the remaining implied mutes', async () => {
  const song = fixtureDetail(fixtureSongs[0]!)
  song.practice.tracks.find(track => track.stemType === 'drums')!.solo = true
  Object.assign(song.practice.tracks.find(track => track.stemType === 'vocals')!, { muted: true, gainDb: -60 })
  const recordingTrack = { ...createDefaultRecordingTrackState(song.id, 'recording-solo'), solo: true }
  song.recordingTracks = [recordingTrack]
  usePlayerStore.getState().loadSong(song)
  vi.spyOn(window.bandbuddy.library, 'get').mockImplementation(async () => structuredClone(song))
  const update = vi.spyOn(window.bandbuddy.recording, 'updateTrack').mockImplementation(async ({ patch }) => {
    Object.assign(recordingTrack, patch)
    return recordingTrack
  })
  await openPractice()
  const mute = document.querySelector('[data-track-order-key="stem:vocals"] .ms-buttons button')!
  fireEvent.click(mute)
  expect(update).not.toHaveBeenCalled()
  expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'vocals'))
    .toMatchObject({ muted: false, gainDb: 0, solo: true })
  expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'drums')!.solo).toBe(true)
  expect(usePlayerStore.getState().song!.recordingTracks[0]!.solo).toBe(true)
  fireEvent.click(document.querySelector('[data-track-order-key="stem:bass"] .ms-buttons button')!)
  const tracks = usePlayerStore.getState().practice!.tracks
  expect(tracks.filter(track => track.solo).map(track => track.stemType)).toEqual(['vocals', 'drums', 'bass'])
  expect(document.querySelector('[data-track-order-key="stem:piano"] .ms-buttons button')!.className).toBe('is-implied-muted')
  await waitFor(() => expect(audio.applyPractice.mock.calls.at(-1)?.[0].tracks).toEqual(tracks))
  fireEvent.click(mute)
  expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'vocals'))
    .toMatchObject({ muted: true, solo: false })
  expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'drums')!.solo).toBe(true)
})
it('output menu consumes transport keys while choosing a channel', async () => {
  await openPractice()
  const menu = await screen.findByRole('combobox', { name: /(?:人声|Vocal)输出通道/ })
  fireEvent.click(menu)
  audio.seek.mockClear()
  fireEvent.keyDown(menu, { key: 'ArrowRight', code: 'ArrowRight' })
  expect(audio.seek).not.toHaveBeenCalled()
})
