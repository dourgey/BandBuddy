import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { dbToGain, type PracticeState, type RecordingTrackState, type SongDetail } from '@shared/domain.js'
import { practiceMix } from '@shared/practice-mix.js'
import type { NativeAudioState } from '@shared/native-audio.js'
import { activeLoopRange } from '@shared/playback.js'
import type { AudioHostClient } from './audio-host.js'
import type { AppPaths } from './paths.js'
import type { BandBuddyDatabase } from './database.js'
import type { MediaService } from './media.js'
import type { ArsenalService } from './arsenal.js'
import { DEFAULT_PLAYBACK_CACHE_MIB, playbackCacheUsage, trimPlaybackCache } from './playback-cache.js'
import { buildAtempoChain } from './export-filter.js'
import { runSignalsmithPitchShift } from './pitch-shift.js'
import { runProcess } from './process.js'
import { RecordingPlaybackService, type RecordingPlaybackSource } from './recording-playback.js'

export class NativeAudioService {
  private pinned = new Set<string>()
  private retiredFiles: Array<{ files: Set<string>; revision: number }> = []
  private replacingRate = false
  private song: SongDetail | null = null
  private practice: PracticeState | null = null
  private sampleRate = 48000
  private serial: Promise<unknown> = Promise.resolve()
  private pendingUpdate: { practice: PracticeState; promise: Promise<void> } | null = null
  private pendingRecordingMix: Promise<void> | null = null
  private switchingSong: Promise<void> | null = null
  private lastState: NativeAudioState | null = null
  private preparation: AbortController | null = null
  private preparingSources = false
  private loadedSourcesKey = ''
  private sourceRefresh: { key: string; promise: Promise<void> } | null = null
  private recordingNodes = new Map<string, { key: string; source: RecordingPlaybackSource }>()
  private retiredNodes: Array<{ revision: number; source: RecordingPlaybackSource }> = []
  constructor(private readonly paths: AppPaths, private readonly database: BandBuddyDatabase, private readonly media: MediaService,
    private readonly host: AudioHostClient, private readonly arsenal: ArsenalService, private readonly emit: (state: NativeAudioState) => void) {
    host.onEvent(event => {
      if (event.event === 'meter' && event.data.timeline) { this.lastState = event.data.timeline; this.releaseRetired(event.data.timeline.sourceRevision ?? -1); this.emit({ ...event.data.timeline, sampleRate: this.sampleRate }) }
      else if (event.event === 'opened' && this.song && host.isTestSession() && event.data.sampleRate !== this.sampleRate) {
        const wasPlaying = this.lastState?.playing
        void this.enqueue(async () => { await this.loadNow(); if (wasPlaying) await host.timeline({ action: 'play' }) }).catch(error => this.emit({ positionMs: this.lastState?.positionMs ?? 0, playing: false, ended: false, generation: 0, countInRemaining: 0, underruns: 0, error: String(error) }))
      }
      else if (event.event === 'crashed' || event.event === 'error') this.emit({ positionMs: this.lastState?.positionMs ?? 0, playing: false, ended: false, generation: 0, countInRemaining: 0, underruns: 0, error: event.data.error })
    })
  }
  enabled(): boolean { return this.database.getSettings().recordingAudio.desktopEngine === 'native' }
  releaseRecording(takeId: string): Promise<void> {
    if (this.song?.recordingTracks.some(track => track.activeTakeId === takeId)) this.pendingRecordingMix = null
    this.preparation?.abort()
    return this.enqueue(async () => {
      if (!this.song?.recordingTracks.some(track => track.activeTakeId === takeId)) return
      if (this.practice && this.lastState) this.practice = { ...this.practice, positionMs: this.lastState.positionMs }
      if (this.host.hasActiveTimeline()) await this.host.timeline({ action: 'unload' })
      this.host.clearTimeline()
      this.pinned.clear()
      await Promise.allSettled([...this.recordingNodes.values()].map(node => node.source.dispose()))
      this.recordingNodes.clear(); this.releaseRetired(); this.loadedSourcesKey = ''
    })
  }
  private releaseRetired(revision = Infinity): void {
    if (this.retiredFiles.length) {
      this.retiredFiles = this.retiredFiles.filter(entry => entry.revision > revision)
    }
    if (!this.retiredNodes.length) return
    const ready = this.retiredNodes.filter(node => node.revision <= revision)
    this.retiredNodes = this.retiredNodes.filter(node => node.revision > revision)
    void Promise.allSettled(ready.map(node => node.source.dispose()))
  }
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    // Loads and transport commands form barriers: never coalesce across them.
    this.pendingUpdate = null
    const next = this.serial.catch(() => undefined).then(action); this.serial = next; return next
  }
  load(songId: string, practice: PracticeState): Promise<void> {
    this.pendingRecordingMix = null
    this.preparation?.abort()
    const loading = this.enqueue(async () => {
      const song = this.database.getSong(songId); if (!song) throw new Error('SONG_NOT_FOUND')
      const previousSong = this.song, previousPractice = this.practice
      this.song = song
      this.practice = practice
      try { await this.loadNow() }
      catch (error) {
        // A failed preparation leaves the previous graph active on the host.
        this.song = previousSong
        this.practice = previousPractice
        throw error
      }
    }).finally(() => { if (this.switchingSong === loading) this.switchingSong = null })
    this.switchingSong = loading
    return loading
  }
  /** The write already returned the committed fader state. Keep the active
   * sources intact and send one gain vector for a burst of mixer changes. */
  updateRecordingMix({ songId, id, activeTakeId, gainDb, muted, solo }: RecordingTrackState): Promise<void> {
    const song = this.song
    if (!song || song.id !== songId || this.practice?.songId !== songId || this.switchingSong) return Promise.resolve()
    const track = song.recordingTracks.find(candidate => candidate.id === id)
    if (!track || track.activeTakeId !== activeTakeId ||
      (track.gainDb === gainDb && track.muted === muted && track.solo === solo)) return Promise.resolve()
    this.song = { ...song, recordingTracks: song.recordingTracks.map(current =>
      current === track ? { ...current, gainDb, muted, solo } : current) }
    if (!activeTakeId || !this.host.hasActiveTimeline()) return Promise.resolve()
    if (this.pendingRecordingMix) return this.pendingRecordingMix
    const pending = nextTurn().then(async () => {
      if (this.pendingRecordingMix !== pending) return
      this.pendingRecordingMix = null
      if (this.song?.id !== songId || this.practice?.songId !== songId || !this.host.hasActiveTimeline()) return
      await this.host.timeline({ action: 'update', state: { tracks: this.controls().tracks } })
    })
    this.pendingRecordingMix = pending
    return pending
  }
  refresh(songId: string): Promise<void> {
    // While loadNow prepares the next song the host may still own the previous one.
    if (this.switchingSong) return this.switchingSong.then(() => this.refresh(songId))
    if (this.song?.id !== songId) return Promise.resolve()
    const song = this.database.getSong(songId)
    if (!song) return Promise.resolve()
    this.pendingRecordingMix = null
    this.song = song
    const key = this.sourceKey(song)
    // Pure mixer changes must not queue behind rendering, hashing or decoding.
    const mix = this.host.hasActiveTimeline() ? this.host.timeline({ action: 'update', state: this.controls() }).then(() => undefined) : Promise.resolve()
    void mix.catch(() => undefined) // It is also awaited below, possibly behind a render.
    if (key === this.loadedSourcesKey) return mix
    if (key === this.sourceRefresh?.key) return Promise.all([mix, this.sourceRefresh.promise]).then(() => undefined)
    const pending = { key, promise: Promise.resolve() }
    pending.promise = this.enqueue(async () => {
      if (this.song?.id !== songId) return
      if (this.sourceKey(this.song) !== key) return
      await mix
      if (this.host.activeSampleRate() && this.host.isTestSession()) await this.loadNow(true)
      else if (!this.host.activeSampleRate()) {
        this.host.clearTimeline()
        this.pinned.clear()
      }
    }).finally(() => { if (this.sourceRefresh === pending) this.sourceRefresh = null })
    this.sourceRefresh = pending
    return pending.promise
  }
  private sourceKey(value: SongDetail): string {
    return JSON.stringify([value.id, value.stems.map(s => [s.type, s.mediaUrl]), value.recordingTracks.map(track => {
      const take = value.recordingTakes.find(t => t.id === track.activeTakeId)
      return [track.id, take?.id, take?.previewMediaUrl.replace(/([?&])effects=[^&]*/g, '$1'), take?.playbackRate, take?.pitchSemitones, track.effects?.enabled ? track.effects.chain : null]
    })])
  }
  private async loadNow(attach = false, replaceRate = false): Promise<void> {
    if (!this.song || !this.practice) return
    const song = this.song, practice = this.practice, sourceKey = this.sourceKey(song)
    if (this.host.activeSampleRate() && !this.host.isTestSession()) throw new Error('录音会话正在使用音频设备，请结束录音后再加载练习播放')
    const abort = new AbortController(); this.preparation = abort
    this.preparingSources = true
    const nextNodes = new Map<string, { key: string; source: RecordingPlaybackSource }>()
    let committed = false
    try {
      const { recordingAudio: settings, libraryRoot } = this.database.getSettings()
      this.sampleRate = this.host.activeSampleRate() ?? (settings.sampleRate || 48000)
      const root = path.join(this.paths.cacheRoot, 'native-playback'); await mkdir(root, { recursive: true })
      if (this.practice.tracks.some(t => (t.outputChannelPair ?? 1) !== 1)) throw new Error('原生引擎当前使用立体声输出；多通道分流请在设置中选择兼容引擎')
      const sources: Array<{ id: string; source: string; rate: number; pitch: number }> = []
      for (const file of this.database.getActiveStemFiles(song.id)) sources.push({ id: file.type, source: this.paths.resolveLibraryPath(libraryRoot, file.relPath), rate: practice.playbackRate, pitch: file.type === 'drums' ? 0 : practice.pitchSemitones ?? 0 })
      const playback = new RecordingPlaybackService(this.paths, this.database, this.media, this.arsenal, this.host)
      const recordingTracks: Array<{ id: string; recording: Record<string, unknown> }> = []
      for (const track of song.recordingTracks) {
        const take = song.recordingTakes.find(t => t.id === track.activeTakeId)
        if (!take) continue
        const file = this.database.getRecordingTakeFile(take.id); if (!file) continue
        const key = JSON.stringify([take.id, file.sourceRelPath, take.alignmentOffsetMs, this.sampleRate, practice.playbackRate, practice.pitchSemitones, practice.metronomeBpm, practice.metronomeOffsetMs, track.effects?.enabled ? track.effects.chain : null])
        const existing = this.recordingNodes.get(track.id)
        const node = existing?.key === key ? existing : { key, source: await playback.open(take, song.durationMs, practice, track.effects, this.sampleRate) }
        nextNodes.set(track.id, node)
        recordingTracks.push({ id: track.id, recording: node.source.config })
      }
      const tracks: Array<{ id: string; path: string }> = []
      // Decode two independent stems at a time, preserving graph order. Wait
      // for both children to exit before cleanup, including on cancellation.
      const decode = async (source: typeof sources[number]) => {
        abort.signal.throwIfAborted(); const info = await stat(source.source)
        const key = createHash('sha256').update(JSON.stringify([source, info.size, info.mtimeMs, this.sampleRate, 'native-v1'])).digest('hex')
        const target = path.join(root, `${key}.wav`)
        if (!existsSync(target)) {
          const temp = path.join(root, `${key}-${randomUUID()}.wav`), pitched = `${temp}.pitch.wav`
          try {
            const ffmpeg = await this.media.tool('ffmpeg'); if (!ffmpeg) throw new Error('FFMPEG_MISSING')
            const filters = buildAtempoChain(source.rate)
            const result = await runProcess(ffmpeg, ['-y', '-v', 'error', '-i', source.source, ...(filters.length ? ['-af', filters.join(',')] : []), '-vn', '-ar', String(this.sampleRate), '-ac', '2', '-c:a', 'pcm_f32le', '-rf64', 'auto', temp], { signal: abort.signal })
            if (result.code) throw new Error(`NATIVE_DECODE_FAILED:${result.stderr}`)
            if (source.pitch) await runSignalsmithPitchShift(this.paths, temp, pitched, source.pitch, abort.signal)
            await rename(source.pitch ? pitched : temp, target)
          } finally { await Promise.all([temp, pitched].map(file => rm(file, { force: true }))) }
        } else {
          const now = new Date()
          await utimes(target, now, now).catch(() => undefined)
        }
        return { id: source.id, path: target }
      }
      let index = 0
      const work = async () => {
        while (index < sources.length) {
          const next = index++
          tracks[next] = await decode(sources[next]!)
        }
      }
      const workers = [work(), work()]
      try { await Promise.all(workers) }
      catch (error) { abort.abort(); await Promise.allSettled(workers); throw error }
      abort.signal.throwIfAborted()
      // A newer source selection supersedes this render. Never attach an old
      // take/tone after the UI and mixer have already moved to the new one.
      if (!this.song || this.sourceKey(this.song) !== sourceKey) return
      if (!this.host.activeSampleRate()) await this.host.startTest({ outputOnly: true, backend: settings.backend === 'auto' ? process.platform === 'darwin' ? 'coreaudio' : 'wasapi-shared' : settings.backend, outputDeviceId: settings.outputDeviceId, sampleRate: this.sampleRate, bufferFrames: settings.bufferFrames })
      if (!this.song || this.sourceKey(this.song) !== sourceKey) return
      const attached = attach && this.host.hasActiveTimeline()
      abort.signal.throwIfAborted()
      if (replaceRate) {
        // Keep the old timeline audible until the replacement is decoded.
        // Once the swap begins, queue subsequent rate edits behind it.
        this.replacingRate = false
        const paused = await this.host.timeline({ action: 'pause' })
        abort.signal.throwIfAborted()
        this.practice = { ...this.practice, positionMs: paused?.positionMs ?? this.lastState?.positionMs ?? practice.positionMs }
      }
      const { gains } = practiceMix(this.song, this.practice)
      const finalTracks = [...tracks, ...recordingTracks].map(track => ({ ...track, gain: gains.get(track.id) ?? 0 }))
      const state = attached ? await this.host.timeline({ action: 'attach', replace: true, tracks: finalTracks, state: this.controls(gains) })
        : await this.host.timeline({ action: 'load', graph: { ...this.controls(gains), sampleRate: this.sampleRate, playbackRate: this.practice.playbackRate, positionMs: this.practice.positionMs, tracks: finalTracks } })
      if (attached) this.retiredFiles.push({ files: this.pinned, revision: state?.requestedSourceRevision ?? Infinity })
      this.pinned = new Set(tracks.map(track => track.path))
      this.loadedSourcesKey = sourceKey
      const retired = [...this.recordingNodes].filter(([id, node]) => nextNodes.get(id) !== node).map(([, node]) => node)
      this.recordingNodes = nextNodes; committed = true
      // A paused timeline may not consume the crossfade for minutes. Release
      // plugin workers only after the decoder acknowledges the new sources.
      this.retiredNodes.push(...retired.map(node => ({ source: node.source, revision: attached ? state?.requestedSourceRevision ?? Infinity : 0 })))
      this.releaseRetired(attached ? state?.sourceRevision ?? -1 : Infinity)
    } finally {
      if (!committed) await Promise.allSettled([...nextNodes].filter(([id, node]) => this.recordingNodes.get(id) !== node).map(([, node]) => node.source.dispose()))
      this.preparingSources = false
      if (this.preparation === abort) this.preparation = null
      // Serialize eviction with loads and never evict a graph still in use.
      await this.trimCache()
    }
  }
  private async trimCache(clear = false): Promise<number> {
    const budget = clear ? 0 : (this.database.getSettings().recordingAudio.playbackCacheMiB ?? DEFAULT_PLAYBACK_CACHE_MIB) * 1048576
    const protectedFiles = new Set(this.pinned)
    for (const entry of this.retiredFiles) for (const file of entry.files) protectedFiles.add(file)
    return trimPlaybackCache(path.join(this.paths.cacheRoot, 'native-playback'), protectedFiles, budget)
  }
  cacheUsage(): Promise<number> { return playbackCacheUsage(path.join(this.paths.cacheRoot, 'native-playback')) }
  clearCache(): Promise<number> { return this.enqueue(() => this.trimCache(true)) }
  private controls(gains = practiceMix(this.song!, this.practice!).gains): Record<string, unknown> {
    const p = this.practice!, loop = activeLoopRange(p)
    return {
      tracks: [...p.tracks.map(t => t.stemType), ...(this.song?.recordingTracks.map(t => t.id) ?? [])].map(id => ({ id, gain: gains.get(id) ?? 0 })),
      masterGain: dbToGain(p.masterGainDb),
      bpm: p.metronomeBpm,
      beatOffsetMs: p.metronomeOffsetMs,
      metronome: p.metronomeEnabled,
      metronomeGainDb: p.metronomeGainDb ?? 0,
      loopStartMs: loop?.startMs ?? 0,
      loopEndMs: loop?.endMs ?? 0,
      eq: p.eq
    }
  }
  update(practice: PracticeState): Promise<void> {
    if (this.song && this.song.id !== practice.songId && !this.switchingSong) return Promise.resolve()
    void this.arsenal.refreshMonitorMix(practice).catch(() => undefined)
    if (!this.switchingSong && this.replacingRate && this.practice && (practice.playbackRate !== this.practice.playbackRate || practice.pitchSemitones !== this.practice.pitchSemitones)) {
      this.preparation?.abort(new Error('RENDER_SUPERSEDED'))
    }
    if (!this.switchingSong && this.preparingSources && !this.preparation?.signal.aborted && this.practice && practice.playbackRate === this.practice.playbackRate && practice.pitchSemitones === this.practice.pitchSemitones) {
      // M/S, master and EQ remain live while the replacement source is built.
      this.practice = practice
      return this.host.hasActiveTimeline() ? this.host.timeline({ action: 'update', state: this.controls() }).then(() => undefined) : Promise.resolve()
    }
    if (this.pendingUpdate?.practice.songId === practice.songId) { this.pendingUpdate.practice = practice; return this.pendingUpdate.promise }
    const pending = { practice, promise: Promise.resolve() }
    pending.promise = this.enqueue(async () => {
      if (this.pendingUpdate === pending) this.pendingUpdate = null
      const practice = pending.practice
      if (this.song?.id !== practice.songId || !this.practice) return
      const previous = this.controls(), old = this.practice
      const rebuild = practice.playbackRate !== this.practice.playbackRate || practice.pitchSemitones !== this.practice.pitchSemitones
      this.practice = practice
      if (!this.host.hasActiveTimeline()) return
      if (rebuild) {
        const playing = this.lastState?.playing
        this.replacingRate = true
        try {
          await this.loadNow(false, true)
          if (playing && !this.switchingSong) await this.host.timeline({ action: 'play' })
        } catch (error) {
          this.practice = old
          if (this.pendingUpdate) return
          throw error
        } finally { this.replacingRate = false }
      } else {
        const changes = Object.fromEntries(Object.entries(this.controls()).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(previous[key])))
        if ('loopStartMs' in changes || 'loopEndMs' in changes) {
          const loop = activeLoopRange(practice)
          changes.loopStartMs = loop?.startMs ?? 0
          changes.loopEndMs = loop?.endMs ?? 0
        }
        if (Object.keys(changes).length) await this.host.timeline({ action: 'update', state: changes })
      }
    })
    this.pendingUpdate = pending
    return pending.promise
  }
  command(action: 'play' | 'pause' | 'seek' | 'unload', params: Record<string, unknown> = {}): Promise<void> {
    if (action === 'unload') {
      this.pendingRecordingMix = null
      this.preparation?.abort()
    }
    return this.enqueue(async () => {
      if (!this.song) return
      if (action === 'play' && this.host.activeSampleRate() && !this.host.isTestSession()) throw new Error('录音进行中，请使用录音播放控制')
      // A restored monitor may own the device without a playback timeline.
      // This happens when recording completion refreshed the song while closed.
      if (!this.host.hasActiveTimeline() && action === 'play') await this.loadNow()
      if (this.host.hasActiveTimeline()) {
        const state = await this.host.timeline({ action, ...params })
        if (state) { this.lastState = state; this.emit({ ...state, sampleRate: this.sampleRate }) }
        if (action === 'pause' && this.host.isPlaybackOnly()) {
          if (this.practice && state) this.practice = { ...this.practice, positionMs: state.positionMs }
          await this.host.stopTest()
          this.releaseRetired()
        }
      } else if (action === 'seek' && this.practice) {
        this.practice = { ...this.practice, positionMs: Number(params.positionMs) }
        this.lastState = { positionMs: this.practice.positionMs, playing: false, ended: false, generation: (this.lastState?.generation ?? 0) + 1, countInRemaining: 0, underruns: 0, error: '' }
        this.emit({ ...this.lastState, sampleRate: this.sampleRate })
      }
      if (action === 'unload') {
        this.song = null; this.practice = null; this.host.clearTimeline(); if (this.host.isPlaybackOnly()) await this.host.stopTest()
        await Promise.allSettled([...this.recordingNodes.values()].map(node => node.source.dispose())); this.recordingNodes.clear()
        this.releaseRetired()
        if (this.pinned.size) {
          this.pinned.clear()
          await this.trimCache()
        }
      }
    })
  }
}
