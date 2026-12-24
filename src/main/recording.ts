import { recoverFloatCapture } from './wave-recovery.js'
import type { ArsenalService } from './arsenal.js'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  type AudioBackend,
  type RecordingAudioSettings,
  type RecordingDeviceInfo,
  type RecordingMeter,
  type RecordingStartRequest,
  type RecordingState,
  type RecordingTake,
  type RecordingTrackState
} from '@shared/domain.js'
import type { AudioHostClient, AudioHostEvent, AudioHostStartResult, AudioHostStopResult } from './audio-host.js'
import type { BandBuddyDatabase } from './database.js'
import type { Logger } from './logger.js'
import type { MediaService } from './media.js'
import type { AppPaths } from './paths.js'
import { runProcess } from './process.js'
import type { RecordingPlaybackService } from './recording-playback.js'
import { RecordingBacking } from './recording-backing.js'
import { managedCapture, managedDirectory, saveRecordingJournal, scanRecordingSessions } from './recording-recovery.js'
import { recordingMonitorGain } from '@shared/practice-mix.js'

interface ResolvedDeviceConfiguration {
  settings: RecordingAudioSettings
  backend: Exclude<AudioBackend, 'auto'>
  input: RecordingDeviceInfo
  output: RecordingDeviceInfo
  sampleRate: number
  inputSampleRate?: number
  bufferFrames: number
  splitDevices: boolean
  deviceAlignmentOffsetMs: number
}

interface SessionMetadata {
  version: 1 | 2 | 3
  id: string
  songId: string
  recordingTrackId: string | null
  capturePath: string
  backingPath: string
  startPositionMs: number
  endPositionMs: number
  playbackRate: number
  pitchSemitones?: number
  plannedEnd: boolean
  segment?: import('@shared/domain.js').RecordingDeviceSnapshot['segment']
  device: ResolvedDeviceConfiguration
  host: AudioHostStartResult | null
  createdAt: string
}

interface ActiveSession extends SessionMetadata {
  backing?: RecordingBacking
  opening?: Promise<AudioHostStartResult>
  stopping?: Promise<RecordingTake | null>
  publishedTakeId?: string
  recordingTrackId: string
  sessionRoot: string
  finalizing: Promise<RecordingTake | null> | null
  cancelled: boolean
}

const idleState = (): RecordingState => ({
  target: 'song',
  phase: 'idle',
  sessionId: null,
  songId: null,
  recordingTrackId: null,
  sourcePositionMs: 0,
  countInRemaining: 0,
  sampleRate: 0,
  bufferFrames: 0,
  latencyMs: 0,
  xruns: 0,
  splitDevices: false,
  message: '',
  error: null
})

const wait = async (milliseconds: number): Promise<void> => await new Promise((resolve) => setTimeout(resolve, milliseconds))

export function resolveRecordingRange(
  songDurationMs: number,
  positionMs: number,
  practice: Pick<RecordingStartRequest['practice'], 'loopEnabled' | 'loopStartMs' | 'loopEndMs'>
): { startPositionMs: number; endPositionMs: number; plannedEnd: boolean } {
  const plannedEnd = practice.loopEnabled && practice.loopStartMs !== null && practice.loopEndMs !== null
    && practice.loopEndMs > practice.loopStartMs
  const startPositionMs = Math.max(0, Math.min(songDurationMs, plannedEnd ? practice.loopStartMs! : positionMs))
  const endPositionMs = Math.max(startPositionMs, Math.min(songDurationMs, plannedEnd ? practice.loopEndMs! : songDurationMs))
  return { startPositionMs, endPositionMs, plannedEnd }
}

export function buildClockCorrectionFilters(sampleRate: number, splitDevices: boolean, ratio = 1): string[] {
  if (!splitDevices) return []
  return [
    ...(Math.abs(ratio - 1) > 0.000001 ? [`asetrate=${(sampleRate * ratio).toFixed(6)}`] : []),
    `aresample=${sampleRate}:async=1000:first_pts=0`
  ]
}

export function calculateTakeAlignmentOffset(
  deviceOffsetMs: number,
  latencyMs: number,
  splitDevices: boolean,
  inputStartOutputFrames: number,
  sampleRate: number
): number {
  const splitCaptureStartMs = splitDevices ? inputStartOutputFrames * 1000 / Math.max(1, sampleRate) : 0
  return deviceOffsetMs - latencyMs + splitCaptureStartMs
}

export class RecordingService {
  arsenal?: ArsenalService
  playback?: RecordingPlaybackService
  beforeDeleteTake?: (takeId: string) => Promise<void>
  async arsenalDeviceConfiguration(preferredOutput?: string) {
    await this.ensureInputPermission()
    const device = await this.resolveDeviceConfiguration(preferredOutput)
    return {
      ...this.hostParameters(device),
      outputName: device.output.name,
      outputEndpointId: device.output.endpointId
    }
  }
  private state = idleState()
  private active: ActiveSession | null = null
  private recovering = false
  private recoveryQueue = Promise.resolve()
  private readonly recoveredSongs = new Set<string>()
  private readonly stopRecovery = new AbortController()
  private discovery?: Promise<void>
  private recoveryHolds = 0
  private preparingId: string | null = null
  private preparationAbort: AbortController | null = null
  private readonly cancelledPreparations = new Set<string>()
  private startingTest = false
  private waveformJobs = new Map<string, { songId: string; abort: AbortController; done: Promise<void> }>()

  private queueWaveform(take: RecordingTake, source: string, songDurationMs: number): void {
    this.waveformJobs.get(take.id)?.abort.abort()
    const abort = new AbortController(), job = { songId: take.songId, abort, done: Promise.resolve() }
    this.waveformJobs.set(take.id, job)
    job.done = (async () => {
      const partial = path.join(path.dirname(source), `peaks-${randomUUID()}.json`)
      try {
        // Analyze only captured samples. Place the small peak array on the song
        // timeline in memory instead of decoding minutes of padded silence.
        await this.media.generatePeaks(source, partial, take.durationMs * (take.deviceSnapshot.clockCorrectionRatio ?? 1), 1800, abort.signal)
        const raw = JSON.parse(await readFile(partial, 'utf8')) as { version: number; sampleRate: number; min: number[]; max: number[] }
        const bins = 1800, min = Array<number>(bins).fill(0), max = Array<number>(bins).fill(0)
        const start = take.startPositionMs + take.alignmentOffsetMs * take.playbackRate
        for (let i = 0; i < raw.max.length; i++) {
          const left = Math.floor((start + i / raw.max.length * take.durationMs * take.playbackRate) / songDurationMs * bins)
          const right = Math.ceil((start + (i + 1) / raw.max.length * take.durationMs * take.playbackRate) / songDurationMs * bins)
          for (let b = Math.max(0, left); b < Math.min(bins, Math.max(left + 1, right)); b++) {
            min[b] = Math.min(min[b]!, raw.min[i] ?? 0); max[b] = Math.max(max[b]!, raw.max[i] ?? 0)
          }
        }
        abort.signal.throwIfAborted()
        const current = this.database.getRecordingTake(take.id)
        if (!current || current.alignmentOffsetMs !== take.alignmentOffsetMs) return
        await writeFile(partial, JSON.stringify({ ...raw, min, max }))
        const output = path.join(path.dirname(source), `preview-${take.alignmentOffsetMs}.peaks.json`)
        await rename(partial, output)
        if (abort.signal.aborted || this.waveformJobs.get(take.id) !== job
          || this.database.getRecordingTake(take.id)?.alignmentOffsetMs !== take.alignmentOffsetMs) return
        this.database.updateRecordingTake(take.id, { peaksRelPath: this.paths.toLibraryRelative(this.database.getSettings().libraryRoot, output) })
        this.changed()
      } catch (error) { if (!abort.signal.aborted) this.logger.warn('recording waveform generation failed; audio remains playable', error) }
      finally { await rm(partial, { force: true }).catch(() => undefined); if (this.waveformJobs.get(take.id) === job) this.waveformJobs.delete(take.id) }
    })()
  }

  constructor(
    private readonly paths: AppPaths,
    private readonly database: BandBuddyDatabase,
    private readonly media: MediaService,
    private readonly host: AudioHostClient,
    private readonly logger: Logger,
    private readonly emitState: (state: RecordingState) => void,
    private readonly emitMeter: (meter: RecordingMeter) => void,
    private readonly changed: () => void,
    private readonly reportRecovery?: (songTitle: string, recovered: number, failed: number) => void
  ) {
    this.host.onEvent((event) => this.handleHostEvent(event))
  }

  getState(): RecordingState { return this.state }
  isActive(): boolean { return !['idle', 'failed'].includes(this.state.phase) }

  startBackgroundRecovery(audioBusy: () => boolean): void {
    this.discovery ??= scanRecordingSessions({
      database: this.database,
      signal: this.stopRecovery.signal,
      busy: () => this.recoveryHolds > 0 || this.isActive() || this.recovering || this.waveformJobs.size > 0 || audioBusy(),
      directory: id => {
        const root = this.database.getSettings().libraryRoot
        return this.recoveredSongs.has(path.join(root, id)) ? null : this.paths.songDirectory(root, id)
      },
      recover: id => this.ensureSongRecovered(id),
      failed: (id, error) => this.logger.warn('recording discovery failed for song', { id, error })
    }).catch(error => {
      if (!this.stopRecovery.signal.aborted) this.logger.warn('background recording discovery failed', error)
    })
  }

  // Wait for the one in-flight publication before moving or deleting its
  // storage. New opens during a hold cannot initiate another publication.
  async withRecoveryPaused<T>(operation: () => Promise<T>, movingSong?: string | true): Promise<T> {
    this.recoveryHolds++
    try {
      await this.recoveryQueue
      if (movingSong) {
        const writes = [...this.waveformJobs.values()].filter(job => movingSong === true || job.songId === movingSong)
        await Promise.allSettled(writes.map(job => job.done))
      }
      return await operation()
    } finally { this.recoveryHolds-- }
  }

  // Foreground opens and background discovery share the publication queue.
  ensureSongRecovered(songId: string): Promise<void> {
    const recovery = this.recoveryQueue.then(async () => {
      if (this.stopRecovery.signal.aborted || this.recoveryHolds || this.active || this.preparingId || this.recovering || this.isActive()) return
      const key = path.join(this.database.getSettings().libraryRoot, songId)
      if (this.recoveredSongs.has(key)) return
      if (await this.recoverInterruptedSessions(songId)) this.recoveredSongs.add(key)
    })
    this.recoveryQueue = recovery.catch(() => undefined)
    return recovery
  }

  async recoverInterruptedSessions(songId?: string): Promise<boolean> {
    if (this.recovering || this.active || this.preparingId) return false
    this.recovering = true
    try {
      const settings = this.database.getSettings()
      let complete = true
      for (const song of this.database.listPlaybackSongs(songId)) {
        const songRoot = this.paths.songDirectory(settings.libraryRoot, song.id)
        const recordingsRoot = path.join(songRoot, 'recordings')
        const root = path.join(songRoot, '.recording-sessions')
        const present = await managedDirectory(songRoot)
        const recordings = present && await managedDirectory(recordingsRoot)
        for (const entry of recordings ? await readdir(recordingsRoot) : []) {
          const match = /^\.deleted-([0-9a-f-]{36})-[0-9a-f-]{36}$/i.exec(entry)
          if (!match) continue
          const trash = path.join(recordingsRoot, entry), original = path.join(recordingsRoot, match[1]!)
          // A crash between the move and database commit must restore the take.
          if (this.database.getRecordingTake(match[1]!)) {
            if (!existsSync(original)) await rename(trash, original).catch(error => this.logger.warn('recording deletion rollback failed', { trash, error }))
          } else await rm(trash, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
        }
        for (const take of this.database.getRecordingTakes(song.id)) {
          if (take.deviceSnapshot.compactRecording && !take.peaksUrl && !this.waveformJobs.has(take.id)) {
            const file = this.database.getRecordingTakeFile(take.id)
            const source = file && this.paths.resolveLibraryPath(settings.libraryRoot, file.sourceRelPath)
            if (source && existsSync(source)) this.queueWaveform(take, source, song.durationMs)
          }
        }
        if (!present || !await managedDirectory(root)) continue
        let recoveredCount = 0, failed = 0
        for (const entry of await readdir(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (this.stopRecovery.signal.aborted || this.active || this.preparingId) return false
          const sessionRoot = path.join(root, entry.name)
          try {
            const metadata = JSON.parse(await readFile(path.join(sessionRoot, 'session.json'), 'utf8')) as SessionMetadata
            if (![1, 2, 3].includes(metadata.version) || metadata.songId !== song.id) throw new Error('RECORDING_SESSION_INVALID')
            const captured = path.join(sessionRoot, 'capture.part.wav')
            metadata.capturePath = captured
            let publication: { takeId: string; result: AudioHostStopResult } | null = null
            try { publication = JSON.parse(await readFile(path.join(sessionRoot, 'publish.json'), 'utf8')) }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
            if (publication) {
              if (!/^[0-9a-f-]{36}$/i.test(publication.takeId)) throw new Error('RECORDING_TAKE_PATH_INVALID')
              const publishedRoot = path.join(recordingsRoot, publication.takeId)
              const published = path.join(publishedRoot, 'source.wav')
              const hasPublished = await managedDirectory(publishedRoot) && await managedCapture(published)
              const committed = this.database.getRecordingTake(publication.takeId)
              if (committed) {
                const hasCapture = await managedCapture(captured)
                if (committed.songId !== song.id || hasPublished === hasCapture) throw new Error('RECORDING_CAPTURE_CONFLICT')
                if (hasCapture) {
                  // Older builds could commit the row, then move the WAV back
                  // on a failed readback. Restore only its exact journaled file.
                  const file = this.database.getRecordingTakeFile(publication.takeId)
                  if (metadata.id !== entry.name || metadata.recordingTrackId !== committed.recordingTrackId
                    || !file || this.paths.resolveLibraryPath(settings.libraryRoot, file.sourceRelPath) !== published
                    || !(publication.result?.frames > 0) || recoverFloatCapture(captured).frames !== publication.result.frames) {
                    throw new Error('RECORDING_CAPTURE_CONFLICT')
                  }
                  await mkdir(publishedRoot, { recursive: true })
                  await rename(captured, published)
                  if (!committed.peaksUrl) this.queueWaveform(committed, published, song.durationMs)
                  recoveredCount++
                  this.changed()
                }
                await rm(sessionRoot, { recursive: true, force: true }); continue
              }
              if (hasPublished) {
                if (await managedCapture(captured)) throw new Error('RECORDING_CAPTURE_CONFLICT')
                metadata.capturePath = published
              }
            }
            if (metadata.id !== entry.name || !await managedCapture(metadata.capturePath)) throw new Error('RECORDING_CAPTURE_MISSING')
            if (!Number.isFinite(metadata.startPositionMs) || !(metadata.playbackRate > 0) || !metadata.device?.settings?.inputChannels?.length) throw new Error('RECORDING_SESSION_INVALID')
            const target = metadata.recordingTrackId ? this.database.getRecordingTrack(metadata.recordingTrackId) : null
            if (target && target.songId !== song.id) throw new Error('RECORDING_TRACK_NOT_FOUND')
            const capture = recoverFloatCapture(metadata.capturePath)
            const probe = await this.media.probe(metadata.capturePath)
            if (!capture.frames || !Number.isFinite(probe.durationMs) || probe.durationMs <= 0) throw new Error('RECORDING_CAPTURE_EMPTY')
            const recordingTrack = target ?? this.database.getRecordingTracks(song.id)[0] ?? this.database.createRecordingTrack(song.id)
            const session: ActiveSession = {
              ...metadata,
              pitchSemitones: metadata.pitchSemitones ?? 0,
              recordingTrackId: recordingTrack.id,
              sessionRoot,
              finalizing: null,
              cancelled: false,
              backing: undefined,
              publishedTakeId: publication?.takeId
            }
            const recovered = await this.finalizeSession(session, {
              ...publication?.result,
              frames: capture.frames,
              sampleRate: probe.sampleRate ?? metadata.device.sampleRate,
              channels: probe.channels ?? metadata.device.settings.inputChannels.length,
              xruns: publication?.result?.xruns ?? 0,
              durationMs: capture.durationMs
            }, true)
            if (recovered) {
              recoveredCount++
              this.logger.info('interrupted recording recovered', { songId: song.id, takeId: recovered.id })
            }
          } catch (error) {
            complete = false
            failed++
            this.logger.warn('interrupted recording could not be recovered', { sessionRoot, error: String(error) })
          }
        }
        if (recoveredCount || failed) this.reportRecovery?.(song.title, recoveredCount, failed)
      }
      return complete
    } finally {
      this.recovering = false
    }
  }

  async devices(): Promise<RecordingDeviceInfo[]> {
    return await this.host.devices()
  }

  async prepareOutputDevice(deviceName: string | null): Promise<boolean> {
    return await this.host.prepareOutputDevice(deviceName)
  }

  async startTest(): Promise<void> {
    await this.arsenal?.stopMonitor()
    await this.recoveryQueue
    this.stopRecovery.signal.throwIfAborted()
    if (this.isActive()) throw new Error('RECORDING_SESSION_BUSY')
    this.startingTest = true
    this.patchState({ phase: 'preparing', message: '正在打开音频输入', error: null })
    try {
      await this.ensureInputPermission()
      const device = await this.resolveDeviceConfiguration()
      if (!this.startingTest) return
      const opened = await this.host.startTest(this.hostParameters(device))
      if (!this.startingTest) return
      this.startingTest = false
      this.patchState({
        phase: 'testing', sampleRate: opened.sampleRate, bufferFrames: opened.bufferFrames,
        latencyMs: opened.latencyMs, splitDevices: opened.splitDevices, message: '输入测试中'
      })
    } catch (error) {
      const cancelled = !this.startingTest
      this.startingTest = false
      if (cancelled) {
        this.setState(idleState())
        return
      }
      this.fail(error)
      throw error
    }
  }

  async stopTest(): Promise<void> {
    const wasStarting = this.startingTest
    this.startingTest = false
    if (this.state.phase === 'testing' || wasStarting) await this.host.stopTest().catch(() => undefined)
    this.setState(idleState())
  }

  async start(request: RecordingStartRequest): Promise<{ sessionId: string }> {
    const startedAt = performance.now()
    await this.arsenal?.stopMonitor()
    await this.recoveryQueue
    this.stopRecovery.signal.throwIfAborted()
    if (this.isActive()) throw new Error('RECORDING_SESSION_BUSY')
    const song = this.database.getSong(request.songId)
    if (!song || !song.stems.length) throw new Error('SONG_NOT_READY')
    if (request.practice.songId !== song.id) throw new Error('RECORDING_SONG_MISMATCH')
    const recordingTrack = this.database.getRecordingTrack(request.recordingTrackId)
    if (!recordingTrack || recordingTrack.songId !== song.id) throw new Error('RECORDING_TRACK_NOT_FOUND')
    const range = resolveRecordingRange(song.durationMs, request.positionMs, request.practice)
    const { startPositionMs, endPositionMs } = range
    const selected = request.practice.segments?.find(s => s.id === request.practice.selectedSegmentId)
    if (endPositionMs - startPositionMs < 50) throw new Error('RECORDING_RANGE_TOO_SHORT')
    const id = randomUUID()
    this.preparingId = id
    this.preparationAbort = new AbortController()
    const settings = this.database.getSettings()
    const songRoot = this.paths.songDirectory(settings.libraryRoot, song.id)
    const sessionRoot = path.join(songRoot, '.recording-sessions', id)
    const capturePath = path.join(sessionRoot, 'capture.part.wav')
    const backingPath = path.join(sessionRoot, 'backing.pcm')
    let backing: RecordingBacking | undefined
    this.patchState({
      phase: 'preparing', sessionId: id, songId: song.id, sourcePositionMs: startPositionMs,
      recordingTrackId: recordingTrack.id, countInRemaining: 0, message: '正在准备录音伴奏', error: null
    })

    try {
      await mkdir(sessionRoot, { recursive: true })
      await this.ensureInputPermission()
      const device = await this.resolveDeviceConfiguration()
      backing = await RecordingBacking.create(request, startPositionMs, endPositionMs, device.sampleRate, backingPath,
        this.paths, this.database, this.media, this.playback, this.preparationAbort.signal)
      if (this.cancelledPreparations.has(id)) throw new Error('RECORDING_CANCELLED')
      const metadata: SessionMetadata = {
        version: 3,
        id,
        songId: song.id,
        recordingTrackId: recordingTrack.id,
        capturePath,
        backingPath,
        startPositionMs,
        endPositionMs,
        playbackRate: request.practice.playbackRate,
        pitchSemitones: request.practice.pitchSemitones ?? 0,
        plannedEnd: range.plannedEnd,
        segment: selected && range.plannedEnd ? { id: selected.id, name: selected.name, stem: request.practice.selectedStem ?? selected.stem, startMs: startPositionMs, endMs: endPositionMs } : undefined,
        device,
        host: null,
        createdAt: new Date().toISOString()
      }
      await saveRecordingJournal(sessionRoot, 'session.json', metadata)
      if (this.cancelledPreparations.has(id)) throw new Error('RECORDING_CANCELLED')
      const effects = recordingTrack.effects ? await this.arsenal?.prepare(recordingTrack.effects.chain) : undefined
      if (this.cancelledPreparations.has(id)) throw new Error('RECORDING_CANCELLED')
      const session: ActiveSession = {
        ...metadata,
        backing,
        recordingTrackId: recordingTrack.id,
        sessionRoot,
        finalizing: null,
        cancelled: false
      }
      this.active = session
      this.preparingId = null
      this.preparationAbort = null
      const preparedAt = performance.now()
      session.opening = this.host.start({
        ...this.hostParameters(device),
        backingPath,
        backingFrames: backing.frames,
        capturePath,
        ...(recordingTrack.effects ? { effects, monitorMode: recordingTrack.effects.monitorMode === 'off' ? 0 : recordingTrack.effects.monitorMode === 'dry' || !recordingTrack.effects.enabled ? 1 : 2, monitorGain: recordingMonitorGain(song, recordingTrack.id, request.practice) } : {}),
        playbackRate: request.practice.playbackRate,
        startPositionMs,
        endPositionMs,
        metronomeEnabled: request.practice.metronomeEnabled,
        metronomeBpm: request.practice.metronomeBpm,
        metronomeOffsetMs: request.practice.metronomeOffsetMs,
        countInBeats: request.practice.countInBeats
      })
      const opened = await session.opening
      session.opening = undefined
      if (session.cancelled) throw new Error('RECORDING_CANCELLED')
      session.host = opened
      this.logger.info('recording start latency', { prepareMs: preparedAt - startedAt, openMs: performance.now() - preparedAt, streamingBacking: true })
      // The initial journal already points to the capture. Losing the extra
      // latency metadata must never cancel a running recording.
      await saveRecordingJournal(sessionRoot, 'session.json', sessionMetadata(session))
        .catch(error => this.logger.warn('recording device metadata refresh failed', error))
      if (this.active !== session || session.stopping || session.finalizing || session.cancelled) return { sessionId: id }
      this.patchState({
        phase: this.state.phase === 'recording' ? 'recording' : request.practice.countInBeats > 0 ? 'countIn' : 'armed',
        sampleRate: opened.sampleRate,
        bufferFrames: opened.bufferFrames,
        latencyMs: opened.latencyMs,
        splitDevices: opened.splitDevices,
        message: opened.splitDevices ? '录音已就绪（输入与输出使用不同设备）' : '录音已就绪'
      })
      void backing.done.catch(error => {
        if (this.active !== session || session.cancelled || session.stopping || session.finalizing) return
        this.logger.error('recording backing stream failed', error)
        // Keep any captured audio if a decoder fails during recording.
        session.stopping = this.stopSession(session, true)
        void session.stopping.then(() => {
          if (!this.active && this.state.phase === 'idle') this.fail(error)
        }, () => { /* stopSession already reported the failure */ })
      })
      return { sessionId: id }
    } catch (error) {
      const cancelled = this.cancelledPreparations.delete(id)
      if (this.preparingId !== id && this.active?.id !== id) throw error
      if (this.active?.id === id) await this.host.cancel().catch(() => undefined)
      await backing?.dispose()
      // A driver may fail to acknowledge start after it already wrote audio.
      // Only explicit discard or a confirmed missing capture permits cleanup.
      if (cancelled || !await managedCapture(capturePath).catch(() => true)) {
        await rm(sessionRoot, { recursive: true, force: true }).catch(() => undefined)
      }
      if (this.preparingId === id) this.preparingId = null
      this.preparationAbort = null
      this.active = null
      if (cancelled) this.setState(idleState())
      else this.fail(error)
      throw error
    }
  }

  async stop(): Promise<RecordingTake | null> {
    const session = this.active
    if (!session) {
      if (this.preparingId) await this.cancel()
      return null
    }
    if (session.cancelled) return null
    if (session.finalizing) return await session.finalizing
    return session.stopping ??= this.stopSession(session)
  }

  private async stopSession(session: ActiveSession, interrupted = false): Promise<RecordingTake | null> {
    const startedAt = performance.now()
    this.patchState({ phase: 'stopping', message: '正在结束录音' })
    // A capture may already be writing while the native start acknowledgement
    // or latency journal is pending. Stop must drain that session, never discard it.
    if (session.opening) await session.opening
    if (session.finalizing) return await session.finalizing
    if (this.active !== session || session.cancelled) return null
    let result: AudioHostStopResult | null
    try {
      result = await this.host.stop()
      this.logger.info('recording stop latency', { stopMs: performance.now() - startedAt })
      if (session.finalizing) return await session.finalizing
      if (!result) throw new Error('录音设备未返回保存结果，原始录音已保留，可重启应用恢复')
    } catch (error) {
      if (session.finalizing) return await session.finalizing
      if (this.active === session) {
        void session.backing?.dispose()
        this.active = null
        this.fail(error)
      }
      throw error
    }
    return await this.beginFinalize(session, result, interrupted)
  }

  async cancel(): Promise<void> {
    const session = this.active
    if (!session) {
      if (this.preparingId) {
        const preparingId = this.preparingId
        this.cancelledPreparations.add(preparingId)
        this.preparationAbort?.abort()
        this.patchState({ phase: 'stopping', message: '正在取消录音准备' })
        while (this.preparingId === preparingId) await wait(20)
      } else if (this.state.phase === 'testing') await this.stopTest()
      return
    }
    if (session.finalizing || session.stopping) {
      await (session.finalizing ?? session.stopping)
      return
    }
    session.cancelled = true
    if (session.opening) {
      // The start catch owns cleanup after the native request settles.
      this.cancelledPreparations.add(session.id)
      while (this.active === session) await wait(20)
      return
    }
    await this.host.cancel().catch(() => undefined)
    await session.backing?.dispose()
    this.active = null
    await rm(session.sessionRoot, { recursive: true, force: true }).catch(() => undefined)
    this.setState(idleState())
  }

  async updateTake(input: { takeId: string; name?: string; alignmentOffsetMs?: number }): Promise<RecordingTake> {
    const take = this.database.getRecordingTake(input.takeId)
    if (!take) throw new Error('RECORDING_TAKE_NOT_FOUND')
    const alignmentChanged = input.alignmentOffsetMs !== undefined && input.alignmentOffsetMs !== take.alignmentOffsetMs
    let regenerated: Awaited<ReturnType<RecordingService['regeneratePreview']>> | null = null
    if (!take.deviceSnapshot.compactRecording && input.alignmentOffsetMs !== undefined && input.alignmentOffsetMs !== take.alignmentOffsetMs) {
      regenerated = await this.regeneratePreview({ ...take, alignmentOffsetMs: input.alignmentOffsetMs })
    }
    let updated: RecordingTake
    try {
      updated = this.database.updateRecordingTake(input.takeId, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.alignmentOffsetMs !== undefined ? { alignmentOffsetMs: input.alignmentOffsetMs } : {}),
        ...(take.deviceSnapshot.compactRecording && alignmentChanged ? { peaksRelPath: null } : {}),
        ...(regenerated ? { previewRelPath: regenerated.previewRelPath, peaksRelPath: regenerated.peaksRelPath } : {})
      })
    } catch (error) {
      if (regenerated) await Promise.all(regenerated.newFiles.map((file) => rm(file, { force: true }).catch(() => undefined)))
      throw error
    }
    if (regenerated) await Promise.all(regenerated.oldFiles.map((file) => rm(file, { force: true }).catch(() => undefined)))
    if (take.deviceSnapshot.compactRecording && alignmentChanged) {
      const file = this.database.getRecordingTakeFile(take.id), song = this.database.getSong(take.songId)
      if (file && song) this.queueWaveform(updated, this.paths.resolveLibraryPath(this.database.getSettings().libraryRoot, file.sourceRelPath), song.durationMs)
    }
    this.changed()
    return updated
  }

  async deleteTrack(trackId: string): Promise<void> {
    if (this.isActive()) throw new Error('请先停止录音或输入测试')
    const track = this.database.getRecordingTrack(trackId)
    if (!track) return
    const takes = this.database.sqlite.prepare('SELECT id FROM recording_takes WHERE recording_track_id = ?').all(trackId) as Array<{ id: string }>
    for (const take of takes) await this.deleteTake(take.id)
    this.database.sqlite.prepare('DELETE FROM recording_tracks WHERE id = ?').run(trackId)
    this.changed()
  }

  async deleteTake(takeId: string): Promise<void> {
    if (this.isActive()) throw new Error('请先停止录音或输入测试')
    const pending = this.waveformJobs.get(takeId); pending?.abort.abort(); await pending?.done
    const file = this.database.getRecordingTakeFile(takeId)
    if (!file) return
    const settings = this.database.getSettings()
    const source = this.paths.resolveLibraryPath(settings.libraryRoot, file.sourceRelPath)
    const recordingsRoot = path.join(this.paths.songDirectory(settings.libraryRoot, file.songId), 'recordings')
    const takeRoot = path.dirname(source)
    const relative = path.relative(recordingsRoot, takeRoot)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('RECORDING_TAKE_PATH_INVALID')
    const remove = async (): Promise<void> => {
      await this.beforeDeleteTake?.(takeId)
      // Move the complete take first. A sharing violation must not remove its
      // database row and make a second click appear to fix the deletion.
      const trash = path.join(recordingsRoot, `.deleted-${takeId}-${randomUUID()}`)
      let moved = false
      for (let attempt = 0; ; attempt++) {
        try { await rename(takeRoot, trash); moved = true; break }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT') break
          if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '')) throw error
          await wait(100 * (attempt + 1))
        }
      }
      try { this.database.deleteRecordingTake(takeId) }
      catch (error) { if (moved) await rename(trash, takeRoot); throw error }
      if (moved) await rm(trash, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(error => this.logger.warn('deleted recording cleanup deferred', { path: trash, error }))
      this.changed()
    }
    if (this.playback) await this.playback.withoutReaders(takeId, remove)
    else await remove()
  }

  selectTake(recordingTrackId: string, takeId: string | null): void {
    this.database.selectRecordingTake(recordingTrackId, takeId)
    this.changed()
  }

  createTrack(songId: string): RecordingTrackState {
    const result = this.database.createRecordingTrack(songId)
    this.changed()
    return result
  }

  updateTrack(
    recordingTrackId: string,
    patch: Partial<Pick<RecordingTrackState, 'name' | 'gainDb' | 'muted' | 'solo'>>
  ): RecordingTrackState {
    const result = this.database.updateRecordingTrackState(recordingTrackId, patch)
    void this.arsenal?.refreshMonitorMix().catch(error => this.logger.warn('monitor mix update failed', error))
    this.changed()
    return result
  }

  async shutdown(save = true): Promise<void> {
    this.stopRecovery.abort()
    await this.discovery
    await this.recoveryQueue
    if (this.startingTest || this.state.phase === 'testing') {
      await this.stopTest()
    } else if (this.preparingId) {
      await this.cancel()
    } else if (this.active) {
      if (save) await this.stop().catch((error) => this.logger.error('recording finalization during shutdown failed', error))
      else await this.cancel()
    }
    for (const job of this.waveformJobs.values()) job.abort.abort()
    await Promise.allSettled([...this.waveformJobs.values()].map(job => job.done))
    await this.host.shutdown()
  }

  async finishForTransition(): Promise<void> {
    if (this.startingTest || this.state.phase === 'testing') await this.stopTest()
    else if (this.preparingId || this.active) await this.stop()
  }

  private async resolveDeviceConfiguration(preferredOutput?: string): Promise<ResolvedDeviceConfiguration> {
    const settings = this.database.getSettings().recordingAudio
    const backend: Exclude<AudioBackend, 'auto'> = settings.backend === 'auto'
      ? (process.platform === 'darwin' ? 'coreaudio' : 'wasapi-shared')
      : settings.backend
    const devices = await this.host.devicesForSession(backend)
    const candidates = devices.filter((device) => device.backend === backend)
    const input = settings.inputDeviceId
      ? candidates.find((device) => device.id === settings.inputDeviceId)
      : candidates.find((device) => device.defaultInput && device.inputChannels > 0) ?? candidates.find((device) => device.inputChannels > 0)
    // A default monitor output may follow the current backing track without
    // changing recording preferences. Never override an explicit interface.
    const companion = preferredOutput && (backend === 'wasapi-shared' || backend === 'coreaudio')
      ? candidates.find(device => device.outputChannels >= 2 && device.endpointId === preferredOutput)
      : undefined
    const output = settings.outputDeviceId
      ? candidates.find((device) => device.id === settings.outputDeviceId)
      : companion ?? candidates.find((device) => device.defaultOutput && device.outputChannels > 0) ?? candidates.find((device) => device.outputChannels > 0)
    if (!input) throw new Error(settings.inputDeviceId ? 'SELECTED_INPUT_DEVICE_MISSING' : 'NO_AUDIO_INPUT_DEVICE')
    if (!output) throw new Error(settings.outputDeviceId ? 'SELECTED_OUTPUT_DEVICE_MISSING' : 'NO_AUDIO_OUTPUT_DEVICE')
    const channels = settings.inputChannels
    if (channels.length !== (settings.inputChannelMode === 'mono' ? 1 : 2)) throw new Error('INPUT_CHANNEL_CONFIGURATION_INVALID')
    if (channels.some((channel) => channel < 0 || channel >= input.inputChannels)) throw new Error('INPUT_CHANNEL_UNAVAILABLE')
    if (channels.length === 2 && channels[1] !== channels[0]! + 1) throw new Error('STEREO_INPUT_CHANNELS_MUST_BE_ADJACENT')
    const independent = backend.startsWith('wasapi') || input.id !== output.id
    const commonRates = input.sampleRates.filter((rate) => output.sampleRates.includes(rate))
    const rates = independent ? output.sampleRates : commonRates
    const ratesUnknown = !output.sampleRates.length || (!independent && !input.sampleRates.length)
    if (!ratesUnknown && rates.length === 0) throw new Error('NO_COMMON_SAMPLE_RATE')
    const sampleRate = settings.sampleRate
      // Preserve the ASIO hardware clock used by other audio clients. RtAudio's
      // preferred rate is inferred (usually 48 kHz), not the current device rate.
      || [backend === 'asio' ? output.currentSampleRate ?? 0 : 0,
        output.preferredSampleRate, input.preferredSampleRate, 48_000, 44_100].find((rate) => rate > 0 && (ratesUnknown || rates.includes(rate)))
      || rates[0]
    if (!sampleRate) throw new Error('NO_COMMON_SAMPLE_RATE')
    if (settings.sampleRate && !ratesUnknown && !rates.includes(settings.sampleRate)) throw new Error('SELECTED_SAMPLE_RATE_UNAVAILABLE')
    const inputSampleRate = !independent || !input.sampleRates.length || input.sampleRates.includes(sampleRate) ? sampleRate : input.preferredSampleRate || input.sampleRates[0]!
    return {
      settings,
      backend,
      input,
      output,
      sampleRate,
      inputSampleRate,
      bufferFrames: settings.bufferFrames,
      splitDevices: independent,
      deviceAlignmentOffsetMs: settings.deviceAlignmentOffsets[
        `${backend}|${settings.inputDeviceId || 'default'}|${settings.outputDeviceId || 'default'}`
      ] ?? settings.alignmentOffsetMs
    }
  }

  private async ensureInputPermission(): Promise<void> {
    if (process.platform !== 'darwin') return
    const { systemPreferences } = await import('electron')
    const status = systemPreferences.getMediaAccessStatus('microphone')
    if (status === 'granted') return
    if (status === 'denied' || status === 'restricted') throw new Error('MICROPHONE_PERMISSION_DENIED')
    if (!await systemPreferences.askForMediaAccess('microphone')) throw new Error('MICROPHONE_PERMISSION_DENIED')
  }

  private hostParameters(device: ResolvedDeviceConfiguration) {
    return {
      backend: device.backend,
      inputDeviceId: device.input.id,
      outputDeviceId: device.output.id,
      inputChannels: device.settings.inputChannels,
      sampleRate: device.sampleRate,
      inputSampleRate: device.inputSampleRate ?? device.sampleRate,
      bufferFrames: device.bufferFrames,
      softwareMonitoring: false
    }
  }

  private handleHostEvent(event: AudioHostEvent): void {
    const session = this.active
    if (session?.cancelled || session?.finalizing) return
    if (event.event === 'crashed') {
      if (session) {
        void session.backing?.dispose()
        this.active = null
        this.fail(new Error(event.data.error))
      } else if (this.state.phase === 'testing') this.fail(new Error(event.data.error))
      return
    }
    if (!session && this.state.phase === 'testing' && event.event === 'meter') {
      this.emitMeter({
        peak: event.data.peak,
        rms: event.data.rms,
        clipped: event.data.clipped,
        sourcePositionMs: event.data.sourcePositionMs,
        recording: event.data.recording
      })
      this.patchState({ xruns: event.data.xruns, message: event.data.xruns > 0 ? '检测到 xrun，请增大 buffer' : '输入测试中' })
      return
    }
    if (!session && this.state.phase === 'testing' && event.event === 'error') {
      this.fail(new Error(event.data.error))
      return
    }
    if (!session) return
    if (event.event === 'error') {
      void session.backing?.dispose()
      if (event.data.capture && event.data.capture.frames > 0) {
        void this.beginFinalize(session, event.data.capture, true).catch(() => { /* finalizeSession reports the error */ })
      } else {
        this.active = null
        this.fail(new Error(event.data.error))
      }
      return
    }
    if (event.event === 'finished') {
      void this.beginFinalize(session, event.data, false).catch(() => { /* finalizeSession reports the error */ })
      return
    }
    if (event.event !== 'meter') return
    session.backing?.advance(event.data.sourcePositionMs)
    this.emitMeter({
      peak: event.data.peak,
      rms: event.data.rms,
      clipped: event.data.clipped,
      sourcePositionMs: event.data.sourcePositionMs,
      recording: event.data.recording
    })
    if (session.stopping || session.finalizing) return
    const phase = event.data.countInRemaining > 0 ? 'countIn' : event.data.recording ? 'recording' : 'armed'
    this.patchState({
      phase,
      sourcePositionMs: event.data.sourcePositionMs,
      countInRemaining: event.data.countInRemaining,
      xruns: event.data.xruns,
      message: phase === 'countIn' ? `预备拍 ${event.data.countInRemaining}` : '正在录音'
    })
  }

  private async beginFinalize(session: ActiveSession, result: AudioHostStopResult, interrupted: boolean): Promise<RecordingTake | null> {
    if (session.finalizing) return await session.finalizing
    session.finalizing = this.finalizeSession(session, result, interrupted)
    return await session.finalizing
  }

  private async finalizeSession(session: ActiveSession, result: AudioHostStopResult, interrupted: boolean): Promise<RecordingTake | null> {
    const cleanup = session.backing?.dispose() ?? Promise.resolve()
    if (session.cancelled) return null
    if (this.active?.id === session.id) this.patchState({ phase: 'finalizing', message: '正在保存录音' })
    try {
      if (!existsSync(session.capturePath)) throw new Error('RECORDING_CAPTURE_MISSING')
      if (result.frames <= 0) {
        // Only remove a verified empty WAV. A stale zero-frame response must
        // never discard samples already flushed by the native writer.
        const capture = recoverFloatCapture(session.capturePath)
        if (!capture.frames) {
          await cleanup
          await rm(session.sessionRoot, { recursive: true, force: true }).catch(() => undefined)
          if (result.outputFrames) throw new Error('录音未收到输入信号，请检查录音设备和输入通道')
          if (this.active === session) {
            this.active = null
            this.setState(idleState())
          }
          return null
        }
        result = { ...result, ...capture }
        interrupted = true
      }
      const settings = this.database.getSettings()
      const song = this.database.getSong(session.songId)
      if (!song) throw new Error('SONG_NOT_FOUND')
      const takeId = session.publishedTakeId ?? randomUUID()
      const songRoot = this.paths.songDirectory(settings.libraryRoot, song.id)
      const finalRoot = path.join(songRoot, 'recordings', takeId)
      await mkdir(finalRoot, { recursive: true })
      const source = path.join(finalRoot, 'source.wav')
      // Capture already is a finalized, lossless float WAV on the same volume.
      // Publishing it is a rename and database transaction, never a whole-file
      // encode, silence pad, effect render or waveform pass.
      // Recover either side of the rename/SQLite boundary after a crash, and
      // recognize an already committed take before removing its old session.
      await saveRecordingJournal(session.sessionRoot, 'publish.json', { takeId, result })
      if (session.capturePath !== source) await rename(session.capturePath, source)
      const correctionRatio = session.device.splitDevices ? result.clockCorrectionRatio ?? 1 : 1
      const alignmentOffsetMs = calculateTakeAlignmentOffset(
        session.device.deviceAlignmentOffsetMs,
        session.host?.latencyMs ?? 0,
        session.device.splitDevices,
        result.inputStartOutputFrames ?? 0,
        result.outputSampleRate ?? result.sampleRate
      )
      const durationMs = result.frames / result.sampleRate * 1000 / correctionRatio
      const endPositionMs = session.plannedEnd
        ? session.endPositionMs
        : Math.min(song.durationMs, session.startPositionMs + durationMs * session.playbackRate)
      let take: RecordingTake
      try { take = this.database.createRecordingTake({
        id: takeId,
        songId: song.id,
        recordingTrackId: session.recordingTrackId,
        name: this.database.nextRecordingTakeName(session.recordingTrackId),
        sourceRelPath: this.paths.toLibraryRelative(settings.libraryRoot, source),
        previewRelPath: this.paths.toLibraryRelative(settings.libraryRoot, source),
        peaksRelPath: null,
        durationMs,
        startPositionMs: session.startPositionMs,
        endPositionMs,
        playbackRate: session.playbackRate,
        pitchSemitones: session.pitchSemitones ?? 0,
        sampleRate: result.sampleRate,
        channels: result.channels,
        alignmentOffsetMs,
        backend: session.device.backend,
        inputDeviceName: session.device.input.name,
        inputChannels: session.device.settings.inputChannels,
        deviceSnapshot: {
          initialAlignmentOffsetMs: alignmentOffsetMs,
          segment: session.segment,
          backend: session.device.backend,
          inputDeviceId: session.device.input.id,
          inputDeviceName: session.device.input.name,
          outputDeviceId: session.device.output.id,
          outputDeviceName: session.device.output.name,
          inputChannels: session.device.settings.inputChannels,
          sampleRate: result.sampleRate,
          bufferFrames: session.host?.bufferFrames ?? session.device.bufferFrames,
          latencyMs: session.host?.latencyMs ?? 0,
          splitDevices: session.device.splitDevices,
          softwareMonitoring: false,
          pluginFaults: result.pluginFaults, audioDiagnostics: result.diagnostics,
          compactRecording: true, clockCorrectionRatio: correctionRatio,
          originalCaptureRelPath: this.paths.toLibraryRelative(settings.libraryRoot, source)
        },
        interrupted
      }) } catch (error) { if (session.capturePath !== source) await rename(source, session.capturePath); throw error }
      if (this.active?.id === session.id) {
        this.active = null
        this.setState(idleState())
      }
      this.changed()
      const removed = cleanup.then(() => rm(session.sessionRoot, { recursive: true, force: true })).catch(error => this.logger.warn('recording session cleanup failed', error))
      if (this.recovering) await removed
      this.queueWaveform(take, source, song.durationMs)
      return take
    } catch (error) {
      if (this.active?.id === session.id) {
        this.active = null
        this.fail(error)
      }
      throw error
    }
  }

  private async regeneratePreview(take: RecordingTake): Promise<{
    previewRelPath: string
    peaksRelPath: string
    newFiles: string[]
    oldFiles: string[]
  }> {
    const song = this.database.getSong(take.songId)
    const file = this.database.getRecordingTakeFile(take.id)
    if (!song || !file) throw new Error('RECORDING_TAKE_NOT_FOUND')
    const settings = this.database.getSettings()
    const source = this.paths.resolveLibraryPath(settings.libraryRoot, file.sourceRelPath)
    const oldPreview = this.paths.resolveLibraryPath(settings.libraryRoot, file.previewRelPath)
    const oldPeaks = file.peaksRelPath ? this.paths.resolveLibraryPath(settings.libraryRoot, file.peaksRelPath) : null
    const revision = randomUUID()
    const preview = path.join(path.dirname(oldPreview), `preview-${revision}.flac`)
    const peaks = path.join(path.dirname(oldPreview), `preview-${revision}.peaks.json`)
    const previewPart = `${preview}.part.flac`
    const peaksPart = `${peaks}.part.json`
    try {
      await this.renderPreviewFile(source, previewPart, song.durationMs, take.startPositionMs, take.playbackRate, take.alignmentOffsetMs)
      await this.media.generatePeaks(previewPart, peaksPart, song.durationMs / take.playbackRate)
      await rename(previewPart, preview)
      await rename(peaksPart, peaks)
    } catch (error) {
      await Promise.all([previewPart, peaksPart, preview, peaks].map((target) => rm(target, { force: true }).catch(() => undefined)))
      throw error
    }
    return {
      previewRelPath: this.paths.toLibraryRelative(settings.libraryRoot, preview),
      peaksRelPath: this.paths.toLibraryRelative(settings.libraryRoot, peaks),
      newFiles: [preview, peaks],
      oldFiles: [oldPreview, ...(oldPeaks ? [oldPeaks] : [])]
    }
  }

  private async renderPreviewFile(
    source: string,
    output: string,
    songDurationMs: number,
    startPositionMs: number,
    playbackRate: number,
    alignmentOffsetMs: number
  ): Promise<void> {
    const ffmpeg = await this.media.tool('ffmpeg')
    if (!ffmpeg) throw new Error('FFMPEG_MISSING')
    const delayMs = startPositionMs / playbackRate + alignmentOffsetMs
    const durationSeconds = Math.max(0.05, songDurationMs / playbackRate / 1000)
    const filters = ['aresample=44100', 'aformat=sample_fmts=fltp:channel_layouts=stereo']
    if (delayMs < 0) filters.push(`atrim=start=${(-delayMs / 1000).toFixed(6)}`, 'asetpts=PTS-STARTPTS')
    else if (delayMs > 0) filters.push(`adelay=${Math.round(delayMs)}:all=1`)
    filters.push(`apad=whole_dur=${durationSeconds.toFixed(6)}`)
    const result = await runProcess(ffmpeg, [
      '-y', '-v', 'error', '-i', source, '-af', filters.join(','), '-t', durationSeconds.toFixed(6),
      '-map_metadata', '-1', '-vn', '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', '-ar', '44100', '-ac', '2', output
    ])
    if (result.code !== 0) throw new Error(`RECORDING_PREVIEW_FAILED:${result.stderr.slice(-800)}`)
  }

  private patchState(patch: Partial<RecordingState>): void {
    this.setState({ ...this.state, ...patch })
  }

  private setState(state: RecordingState): void {
    this.state = state
    this.emitState(state)
  }

  private fail(error: unknown): void {
    const message = String(error).replace(/^Error:\s*/, '')
    // Retry a failed capture on the next open, without a database read in
    // this error path (the database itself may have failed).
    if (this.state.songId) {
      for (const key of this.recoveredSongs) if (path.basename(key) === this.state.songId) this.recoveredSongs.delete(key)
    }
    this.setState({ ...this.state, phase: 'failed', message: '录音已停止', error: message })
    this.logger.error('recording session failed', { error: message })
  }
}

function sessionMetadata(session: ActiveSession): SessionMetadata {
  return {
    version: 3,
    id: session.id,
    songId: session.songId,
    recordingTrackId: session.recordingTrackId,
    capturePath: session.capturePath,
    backingPath: session.backingPath,
    startPositionMs: session.startPositionMs,
    endPositionMs: session.endPositionMs,
    playbackRate: session.playbackRate,
    pitchSemitones: session.pitchSemitones ?? 0,
    plannedEnd: session.plannedEnd,
    segment: session.segment,
    device: session.device,
    host: session.host,
    createdAt: session.createdAt
  }
}

export async function repairWaveHeader(file: string): Promise<void> {
  recoverFloatCapture(file)
}
