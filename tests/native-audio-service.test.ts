import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NativeAudioService } from '../src/main/native-audio.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { createDefaultRecordingTrackState, type RecordingTake } from '../packages/shared/src/domain.js'

function setup() {
  const song = fixtureDetail(fixtureSongs[0]!), emit = vi.fn()
  let active = true
  const host = {
    onEvent: vi.fn(), activeSampleRate: () => active ? 48000 : null,
    isPlaybackOnly: () => active, isTestSession: () => active, hasActiveTimeline: () => active, clearTimeline: vi.fn(),
    stopTest: vi.fn(async () => { active = false }),
    timeline: vi.fn(async (_params: Record<string, unknown>) => ({ positionMs: 1700, playing: false, ended: false, generation: 1, countInRemaining: 0, underruns: 0, error: '' }))
  }
  const service = new NativeAudioService({} as never, {} as never, {} as never, host as never, { refreshMonitorMix: vi.fn(async () => {}) } as never, emit)
  Object.assign(service, { song, practice: song.practice })
  return { service, host, emit, song }
}

function setupMixer() {
  const result = setup()
  const { song } = result
  const first = { ...createDefaultRecordingTrackState(song.id, 'one'), activeTakeId: 'take-one' }
  const second = { ...createDefaultRecordingTrackState(song.id, 'two'), activeTakeId: 'take-two' }
  song.recordingTracks = [first, second]
  song.recordingTakes = song.recordingTracks.map(track => ({
    id: track.activeTakeId, recordingTrackId: track.id, previewMediaUrl: 'bandbuddy-media://recordings/' + track.activeTakeId
  } as RecordingTake))
  return { ...result, first, second }
}

describe('native recording mixer', () => {
  it('combines rapid fader and solo changes for different tracks even during source preparation', async () => {
    const { service, host, first, second } = setupMixer()
    Object.assign(service, { preparingSources: true, serial: new Promise(() => {}) })
    const edits = Array.from({ length: 120 }, (_, i) => service.updateRecordingMix({ ...first, gainDb: -0.05 * (i + 1), solo: true }))
    edits.push(service.updateRecordingMix({ ...second, solo: true, gainDb: -12 }))
    await Promise.all(edits)
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'update', state: {
      tracks: expect.arrayContaining([
        { id: 'drums', gain: 0 }, { id: 'one', gain: expect.closeTo(0.501187) }, { id: 'two', gain: expect.closeTo(0.251189) }
      ])
    } })
    await Promise.all([
      service.updateRecordingMix({ ...first, solo: true, muted: true }),
      service.updateRecordingMix({ ...second, solo: true, gainDb: -60 })
    ])
    expect(host.timeline).toHaveBeenLastCalledWith({ action: 'update', state: {
      tracks: expect.arrayContaining([{ id: 'drums', gain: 1 }, { id: 'one', gain: 0 }, { id: 'two', gain: 0 }])
    } })
    expect(host.timeline).toHaveBeenCalledTimes(2)
  })

  it('ignores unrelated edits, missing tracks and stale take selections without reopening the device', async () => {
    const { service, host, first } = setupMixer()
    await service.updateRecordingMix({ ...first, name: '改名' })
    await service.updateRecordingMix({ ...first, songId: 'another', solo: true })
    await service.updateRecordingMix({ ...first, activeTakeId: 'other', solo: true })
    await service.updateRecordingMix({ ...first, id: 'deleted', solo: true })
    host.hasActiveTimeline = () => false
    await service.updateRecordingMix({ ...first, gainDb: -9 })
    expect(host.timeline).not.toHaveBeenCalled()
    host.hasActiveTimeline = () => true
    await service.updateRecordingMix({ ...first, gainDb: -9 })
    expect(host.timeline).not.toHaveBeenCalled()
  })

  it('drops queued gains at song changes and unload, including updates while the previous timeline is still active', async () => {
    const { service, host, first, song } = setupMixer()
    const next = fixtureDetail(fixtureSongs[1]!)
    const nextTrack = { ...first, songId: next.id }
    next.recordingTracks = [nextTrack]
    Object.assign(service, { database: { getSong: () => next } })
    let finish!: () => void
    const load = vi.spyOn(service as unknown as { loadNow(): Promise<void> }, 'loadNow')
      .mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const pending = service.updateRecordingMix({ ...first, muted: true })
    const changing = service.load(next.id, next.practice)
    const stale = service.refresh(song.id)
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    await pending
    await service.updateRecordingMix({ ...nextTrack, solo: true })
    const late = service.update({ ...song.practice, masterGainDb: -30 })
    finish()
    await Promise.all([changing, stale, late])
    await service.updateRecordingMix({ ...first, solo: true })
    await Promise.all([service.updateRecordingMix({ ...nextTrack, muted: true }), service.command('unload')])
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'unload' })
  })

  it('uses the full authoritative refresh instead of a redundant pending gain update', async () => {
    const { service, host, first, song } = setupMixer()
    const committed = { ...first, muted: true }
    const latest = { ...song, recordingTracks: [committed] }
    const getSong = vi.fn(() => latest)
    Object.assign(service, { database: { getSong }, loadedSourcesKey: (service as unknown as { sourceKey(value: typeof song): string }).sourceKey(latest) })
    await Promise.all([service.updateRecordingMix(committed), service.refresh(song.id)])
    expect(getSong).toHaveBeenCalledOnce()
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'update', state: expect.objectContaining({
      masterGain: 1, tracks: expect.arrayContaining([{ id: 'one', gain: 0 }])
    }) })
  })
})

describe('native playback lifetime', () => {
  it('keeps edits for a failed song load out of the previous timeline', async () => {
    const { service, host, song } = setup()
    const next = fixtureDetail(fixtureSongs[1]!)
    Object.assign(service, { database: { getSong: () => next } })
    vi.spyOn(service as unknown as { loadNow(): Promise<void> }, 'loadNow').mockRejectedValueOnce(new Error('decode failed'))
    await expect(service.load(next.id, next.practice)).rejects.toThrow('decode failed')
    await service.update({ ...next.practice, masterGainDb: -6 })
    expect(host.timeline).not.toHaveBeenCalled()
    await service.update({ ...song.practice, masterGainDb: -6 })
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'update', state: { masterGain: expect.closeTo(.501187) } })
  })

  it('uses the latest gain edit and pause cursor while switching the rendered playback rate', async () => {
    const { service, host, song } = setup()
    const cacheRoot = await mkdtemp(path.join(tmpdir(), 'bb-native-rate-'))
    try {
      Object.assign(service, {
        paths: { cacheRoot }, lastState: { playing: true, positionMs: 300 },
        database: { getSettings: () => ({ recordingAudio: {} }), getActiveStemFiles: () => [] }
      })
      const practice = { ...song.practice, playbackRate: .75 }
      const pause = host.timeline.getMockImplementation()!
      let finish!: () => void
      host.timeline.mockImplementationOnce(async params => {
        await new Promise<void>(resolve => { finish = resolve })
        return pause(params)
      })
      const changing = service.update(practice)
      await vi.waitFor(() => expect(host.timeline).toHaveBeenCalledWith({ action: 'pause' }))
      await service.update({ ...practice, masterGainDb: -12 })
      finish()
      await changing
      expect(host.timeline.mock.calls.map(([params]) => params.action)).toEqual(['pause', 'update', 'load', 'play'])
      expect(host.timeline.mock.calls[2]![0].graph).toMatchObject({
        playbackRate: .75, positionMs: 1700, masterGain: expect.closeTo(.251189)
      })
    } finally { await rm(cacheRoot, { recursive: true, force: true }) }
  })

  it('unloads file readers before deleting the active take and retains the song for refresh', async () => {
    const { service, host, song } = setup()
    song.recordingTracks = [{ ...createDefaultRecordingTrackState(song.id, 'record'), activeTakeId: 'take' }]
    const dispose = vi.fn(async () => undefined)
    Object.assign(service, { recordingNodes: new Map([['record', { key: 'take', source: { dispose } }]]) })
    await service.releaseRecording('unrelated')
    expect(host.timeline).not.toHaveBeenCalled()
    await service.releaseRecording('take')
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'unload' })
    expect(dispose).toHaveBeenCalledOnce()
    expect((service as unknown as { song: unknown }).song).toBe(song)
  })
  it('updates recording M/S without waiting for or restarting the current tone render', async () => {
    const { service, host, song } = setup()
    song.recordingTracks = [{ ...createDefaultRecordingTrackState(song.id, 'record'), activeTakeId: 'take', solo: true }]
    song.recordingTakes = [{ id: 'take', previewMediaUrl: 'bandbuddy-media://song/a/recording-preview/b?effects=first' } as RecordingTake]
    Object.assign(service, { database: { getSong: () => song } })
    let finish!: () => void
    const load = vi.spyOn(service as unknown as { loadNow(): Promise<void> }, 'loadNow').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const tone = service.refresh(song.id)
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    song.recordingTracks[0]!.muted = true
    song.recordingTakes[0]!.previewMediaUrl = 'bandbuddy-media://song/a/recording-preview/b?effects=second'
    const mix = service.refresh(song.id)
    expect(host.timeline).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'update', state: expect.objectContaining({ tracks: expect.arrayContaining([{ id: 'record', gain: 0 }]) }) }))
    expect(load).toHaveBeenCalledOnce()
    finish(); await Promise.all([tone, mix])
    expect(load).toHaveBeenCalledOnce()
  })
  it('keeps stem solo, master and EQ live while a recording source is being prepared', async () => {
    const { service, host, song } = setup()
    Object.assign(service, { preparingSources: true, serial: new Promise(() => {}) })
    const practice = { ...song.practice, masterGainDb: -6, tracks: song.practice.tracks.map(t => ({ ...t, solo: t.stemType === 'vocals' })) }
    await service.update(practice)
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'update', state: expect.objectContaining({
      masterGain: expect.closeTo(.501187), tracks: expect.arrayContaining([{ id: 'drums', gain: 0 }])
    }) })
  })
  it('rebuilds the saved recording timeline when monitoring reopened an empty device', async () => {
    const { service, host } = setup()
    let loaded = false
    host.isPlaybackOnly = () => false
    host.hasActiveTimeline = () => loaded
    const load = vi.spyOn(service as unknown as { loadNow(): Promise<void> }, 'loadNow').mockImplementation(async () => { loaded = true })
    await service.command('pause')
    expect(host.timeline).not.toHaveBeenCalled()
    await service.command('play')
    expect(load).toHaveBeenCalledOnce()
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'play' })
  })
  it('coalesces pending EQ edits and sends only the latest EQ without mixer or transport changes', async () => {
    const { service, host, song } = setup()
    const updates = Array.from({ length: 200 }, (_, i) => service.update({ ...song.practice,
      eq: { ...song.practice.eq, enabled: true, mode: 'parametric', nodes: [{ id: 'node', frequency: 20 + i * 80, gainDb: 6, q: 1 }] }
    }))
    await Promise.all(updates)
    expect(host.timeline).toHaveBeenCalledExactlyOnceWith({ action: 'update', state: { eq: expect.objectContaining({ nodes: [{ id: 'node', frequency: 15940, gainDb: 6, q: 1 }] }) } })
    await service.update({ ...song.practice, eq: { ...song.practice.eq, enabled: true } })
    expect(host.timeline.mock.calls[1]![0]).toEqual({ action: 'update', state: { eq: { ...song.practice.eq, enabled: true } } })
  })
  it('does not coalesce EQ changes across a seek command', async () => {
    const { service, host, song } = setup()
    const first = { ...song.practice, eq: { ...song.practice.eq, enabled: true } }
    const second = { ...first, eq: { ...first.eq, mode: 'parametric' as const } }
    await Promise.all([service.update(first), service.command('seek', { positionMs: 2300 }), service.update(second)])
    expect(host.timeline.mock.calls.map(call => call[0])).toEqual([
      { action: 'update', state: { eq: first.eq } }, { action: 'seek', positionMs: 2300 }, { action: 'update', state: { eq: second.eq } }
    ])
  })
  it('releases a playback-only device on pause and seeks while closed without reopening it', async () => {
    const { service, host, emit, song } = setup()
    await service.command('pause')
    expect(host.stopTest).toHaveBeenCalledOnce()
    await service.command('seek', { positionMs: 2400 })
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ positionMs: 2400, playing: false }))
    await service.update({ ...song.practice, masterGainDb: -12, positionMs: 2400 })
    expect(host.timeline).toHaveBeenCalledOnce()
    await service.command('unload')
    expect(host.clearTimeline).toHaveBeenCalledOnce()
  })
  it('does not close a shared monitoring stream when playback pauses', async () => {
    const { service, host } = setup()
    host.isPlaybackOnly = () => false
    await service.command('pause')
    expect(host.stopTest).not.toHaveBeenCalled()
    await service.command('unload')
    expect(host.timeline).toHaveBeenLastCalledWith({ action: 'unload' })
    expect(host.stopTest).not.toHaveBeenCalled()
  })
  it('keeps practice updates and transport commands out of an active formal recording', async () => {
    const { service, host, song } = setup()
    host.isPlaybackOnly = () => false; host.isTestSession = () => false; host.hasActiveTimeline = () => false
    await service.update({ ...song.practice, masterGainDb: -6 })
    await service.command('pause')
    await expect(service.command('play')).rejects.toThrow('录音进行中')
    await service.command('unload')
    expect(host.timeline).not.toHaveBeenCalled()
    expect(host.stopTest).not.toHaveBeenCalled()
  })
})
