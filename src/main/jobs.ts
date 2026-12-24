import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync } from 'node:fs'
import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Notification } from 'electron'
import {
  FOUR_STEM_ORDER,
  type SeparationMode,
  GUITAR_SPLIT_STEMS,
  VOCAL_SPLIT_STEMS,
  VOCAL_SEPARATION_PROFILES,
  type VocalModelId,
  type VocalSplitCompleted,
  LEGACY_STEM_ORDER,
  type GuitarSeparationQuality,
  type JobRecord,
  type StemStorageFormat,
  type StemType
} from '@shared/domain.js'
import { runNativeSix } from './native-six.js'
import { prepareVocalModel } from './vocal-models.js'
import { isVideoSource } from '@shared/media-formats.js'
import type { BandBuddyDatabase, GuitarSplitJobPayload, VocalSplitJobPayload, StoredStemInput } from './database.js'
import type { ExportPayload, ExportService } from './exporter.js'
import type { Logger } from './logger.js'
import type { MediaService } from './media.js'
import type { AppPaths } from './paths.js'
import { RUNTIME_VERSIONS, type RuntimeManager } from './runtime.js'
import { fallbackComputeDevice } from './runtime-device.js'
import { classifyJobError, finishedStatuses } from './job-state.js'
import { ProgressCoalescer } from './progress-coalescer.js'
import { diagnostics } from './diagnostics.js'
import { DiagnosticError, errorEvidence } from './diagnostic-errors.js'

interface SeparationPayload {
  separationMode?: SeparationMode
  sourceRelPath: string
  storageFormat?: StemStorageFormat
  retry?: number
  deviceOverride?: 'cuda' | 'mps' | 'cpu'
  enableGuitarSplitOnSuccess?: boolean
  guitarQuality?: GuitarSeparationQuality
  environmentRepairs?: number
  vocalModelId?: VocalModelId
}

interface NormalizePayload {
  files: Array<{ type: StemType; relPath: string; name?: string }>
  targetDurationMs: number
  padMismatched: boolean
}

export class JobScheduler {
  isBusy(): boolean { return this.active !== null || this.running }
  private running = false
  private stopping = false
  private drainTask: Promise<void> | null = null
  private active: { id: string; songId: string | null; controller: AbortController } | null = null
  private exporter: ExportService | null = null
  private readonly progress = new ProgressCoalescer<Parameters<BandBuddyDatabase['setJobState']>>(args => {
    this.database.setJobState(...args)
    this.changed(args[0])
  })

  private setJobState(...args: Parameters<BandBuddyDatabase['setJobState']>): void {
    if (this.active?.id === args[0]) {
      if (this.active.controller.signal.aborted && !finishedStatuses.includes(args[1])) return
      this.progress.cancel()
    }
    this.database.setJobState(...args)
    if (finishedStatuses.includes(args[1])) this.changed(args[0])
  }

  private reportProgress(...args: Parameters<BandBuddyDatabase['setJobState']>): void {
    if (this.active?.controller.signal.aborted) return
    this.progress.push(args, `${args[0]}:${args[1]}:${args[2]}`)
  }

  constructor(
    private readonly paths: AppPaths,
    private readonly database: BandBuddyDatabase,
    private readonly runtime: RuntimeManager,
    private readonly media: MediaService,
    private readonly logger: Logger,
    private readonly changed: (jobId?: string) => void,
    private readonly libraryChanged: () => void,
    private readonly guitarSplitCompleted: (songId: string) => void = () => undefined,
    private readonly vocalSplitCompleted: (result: VocalSplitCompleted) => void = () => undefined,
    private readonly liveAudioActive: () => boolean = () => false
  ) {
    runtime.onChange((info) => {
      if (info.status === 'ready') {
        if (database.unblockRuntimeJobs()) this.libraryChanged()
        this.kick()
        changed()
      }
    })
  }

  setExporter(exporter: ExportService): void {
    this.exporter = exporter
  }

  kick(): void {
    if (this.running || this.stopping) return
    this.running = true
    queueMicrotask(() => {
      if (this.stopping) { this.running = false; return }
      const task = this.drain()
      this.drainTask = task
      void task.finally(() => { if (this.drainTask === task) this.drainTask = null }).catch(error => this.logger.error('task scheduler failed', error))
    })
  }

  private async drain(): Promise<void> {
    try {
      while (!this.active && !this.stopping) {
        const live = this.liveAudioActive()
        if (live) this.runtime.releaseIdleWorker?.()
        const job = this.database.nextQueuedJob(live)
        if (!job) break
        if (this.skipStaleRefinement(job)) continue
        // Detection can itself launch probes; defer it before live capture too.
        if (['separate', 'guitarSplit', 'vocalSplit'].includes(job.type) && this.liveAudioActive()) break
        const mode = job.type === 'separate' ? (job.payload as SeparationPayload).separationMode ?? 'auto' : undefined
        const canFallback = mode === 'auto' && !!this.runtime.getInfo().nativeSix
        let native = mode === 'onnx' || (canFallback && !existsSync(this.runtime.pythonExecutable()))
        if (!native && (mode || job.type === 'guitarSplit' || job.type === 'vocalSplit')) {
          let ready = false
          try {
            await this.runtime.ensureDetected()
            ready = this.runtime.getInfo().status === 'ready'
          }
          catch (error) { this.logger.warn('runtime detection failed before job', error) }
          if (this.stopping) break
          if (this.database.getJob(job.id)?.status !== 'queued') continue
          native = !ready && canFallback
          if (!ready && !native) {
            this.setJobState(job.id, 'blockedRuntime', '等待安装本地分离环境', 0)
            this.changed()
            this.libraryChanged()
            continue
          }
        }
        if (this.stopping) break
        if (this.database.getJob(job.id)?.status !== 'queued') continue
        if (['separate', 'guitarSplit', 'vocalSplit'].includes(job.type) && this.liveAudioActive()) break
        const controller = new AbortController()
        this.active = { id: job.id, songId: job.songId, controller }
        try {
          await diagnostics.withScope({ jobId: job.id }, () => this.runJob(job, controller.signal, native))
        } catch (error) {
          if (this.database.getJob(job.id)?.status === 'completed') {
            this.logger.warn('job completed but follow-up failed', { jobId: job.id, error })
          } else if (!this.stopping) await this.handleFailure(job, error, controller.signal.aborted)
        } finally {
          this.progress.cancel()
          this.active = null
          this.changed()
          this.libraryChanged()
        }
      }
    } finally {
      this.running = false
      if (!this.stopping && !this.active && this.database.nextQueuedJob(this.liveAudioActive()) && !this.liveAudioActive()) this.kick()
    }
  }

  private skipStaleRefinement(job: JobRecord & { payload: unknown }): boolean {
    if (!job.songId || (job.type !== 'guitarSplit' && job.type !== 'vocalSplit')) return false
    const { baseSeparationId: base, candidate } = job.payload as GuitarSplitJobPayload | VocalSplitJobPayload
    if (base && (candidate ? this.database.versionFiles(job.songId, base).length > 0
      : this.database.getSongRow(job.songId)?.active_separation_id === base)) return false
    this.setJobState(job.id, 'cancelled', '原分轨已更新，已跳过旧任务', 0, 'STALE_REFINEMENT')
    this.libraryChanged()
    return true
  }

  private async runJob(job: JobRecord & { payload: unknown }, signal: AbortSignal, native: boolean): Promise<void> {
    if (!job.songId) throw new Error('JOB_SONG_MISSING')
    if (job.type === 'separate') await this.runSeparation(job.id, job.songId!, job.payload as SeparationPayload, signal, native)
    else if (job.type === 'vocalSplit') await this.runVocalSplit(job.id, job.songId!, job.payload as VocalSplitJobPayload, signal)
    else if (job.type === 'guitarSplit') await this.runGuitarSplit(job.id, job.songId!, job.payload as GuitarSplitJobPayload, signal)
    else if (job.type === 'normalizeStems') await this.runNormalize(job.id, job.songId!, job.payload as NormalizePayload, signal)
    else if (job.type === 'export') {
      if (!this.exporter) throw new Error('EXPORT_SERVICE_NOT_READY')
      const payload = job.payload as ExportPayload
      if (!payload.snapshot && !payload.request.snapshot) throw new Error('旧导出任务没有保存混音参数，请重新选择导出')
      this.setJobState(job.id, 'preparing', '准备导出', 0.01)
      await this.exporter.run(payload.request, payload.outputPaths, signal, (progress, phase) => {
        this.reportProgress(job.id, 'postprocessing', phase, progress)
      }, payload)
      this.setJobState(job.id, 'completed', '导出完成', 1)
      this.notify('导出完成', this.database.getSong(job.songId!)?.title ?? 'BandBuddy')
    } else throw new Error('UNSUPPORTED_JOB_TYPE')
  }

  // Move only fully prepared stems into a new version. Publication is synchronous,
  // so cancellation cannot slip between the final signal check and the DB commit.
  private async publishStems<T>(
    libraryRoot: string, songRoot: string, preparedRoot: string,
    encoded: { stored: StoredStemInput[]; extension: 'flac' | 'mp3' },
    signal: AbortSignal, commit: () => T
  ): Promise<T> {
    signal.throwIfAborted()
    const finalRoot = path.join(songRoot, 'versions', randomUUID())
    mkdirSync(path.dirname(finalRoot), { recursive: true })
    await rename(preparedRoot, finalRoot)
    try {
      signal.throwIfAborted()
      for (const stem of encoded.stored) {
        stem.relPath = this.paths.toLibraryRelative(libraryRoot, path.join(finalRoot, `${stem.type}.${encoded.extension}`))
        stem.peaksRelPath = this.paths.toLibraryRelative(libraryRoot, path.join(finalRoot, `${stem.type}.peaks.json`))
      }
      this.progress.cancel()
      return commit()
    } catch (error) {
      await this.cleanupDirectory(finalRoot)
      throw error
    }
  }

  private async cleanupDirectory(directory: string): Promise<void> {
    await rm(directory, { recursive: true, force: true }).catch(error => this.logger.warn('job cleanup failed', error))
  }

  private async runSeparation(jobId: string, songId: string, payload: SeparationPayload, signal: AbortSignal, native: boolean): Promise<void> {
    const settings = this.database.getSettings()
    const source = this.paths.resolveLibraryPath(settings.libraryRoot, payload.sourceRelPath)
    const songRoot = this.paths.songDirectory(settings.libraryRoot, songId)
    const taskRoot = path.join(songRoot, '.tasks', jobId)
    const workerRoot = path.join(taskRoot, 'worker')
    const preparedRoot = path.join(taskRoot, 'prepared')
    mkdirSync(workerRoot, { recursive: true })
    mkdirSync(preparedRoot, { recursive: true })
    let separationSource = source
    const videoSource = isVideoSource(source)
    if (videoSource) {
      this.setJobState(jobId, 'preparing', '正在提取视频音频', 0.01)
      this.changed()
      separationSource = path.join(taskRoot, 'video-audio.wav')
      await this.media.extractVideoAudio(source, path.join(taskRoot, 'video-audio.part.wav'), separationSource, signal)
      const previousVideo = this.database.getVideoRelative(songId)
      if (!previousVideo || !existsSync(this.paths.resolveLibraryPath(settings.libraryRoot, previousVideo))) {
        this.setJobState(jobId, 'preparing', '正在准备同步播放视频', 0.06)
        this.changed()
        const video = await this.media.prepareVideo(source, taskRoot, path.join(songRoot, 'source'), signal)
        this.database.setVideoRelative(songId, this.paths.toLibraryRelative(settings.libraryRoot, video))
      }
    } else {
      this.setJobState(jobId, 'preparing', '正在解码音频', 0.01)
      this.changed()
      separationSource = path.join(taskRoot, 'source-audio.wav')
      await this.media.decodeAudio(source, path.join(taskRoot, 'source-audio.part.wav'), separationSource, signal)
    }
    if (signal.aborted) throw new Error('JOB_CANCELLED')
    const preparationProgress = videoSource ? 0.12 : 0.01
    // Jobs queued by 1.x did not include a format snapshot and always produced FLAC.
    const storageFormat: StemStorageFormat = payload.storageFormat ?? 'flac24'
    const four = payload.separationMode === 'subroformer'
    if (four) {
      this.setJobState(jobId, 'preparing', '准备高质量四轨模型', preparationProgress)
      await this.runtime.prepareOfflineFour(settings.modelRoot, signal, message => {
        this.reportProgress(jobId, 'preparing', message, preparationProgress)
      })
    }
    const nativeWorker = async () => {
      this.setJobState(jobId, 'preparing', '正在校验兼容六轨模型', preparationProgress)
      this.changed()
      let ready = preparationProgress
      const graph = await this.runtime.prepareNativeSix(settings.modelRoot, signal, (message, fraction) => {
        ready = Math.max(ready, preparationProgress + fraction * 0.12)
        this.reportProgress(jobId, 'preparing', message, ready)
      })
      const result = await runNativeSix(this.paths, graph, separationSource, workerRoot, signal, fraction => {
        this.reportProgress(jobId, 'separating', '正在生成六轨 · ONNX CPU', ready + fraction * (0.82 - ready))
      })
      return { selected: 'cpu' as const, result }
    }
    const fallbackSix = async () => {
      signal.throwIfAborted()
      native = true
      await rm(workerRoot, { recursive: true, force: true })
      mkdirSync(workerRoot, { recursive: true })
      return nativeWorker()
    }
    const worker = native ? await nativeWorker() : await this.runStemWorker(
      jobId, { ...payload, storageFormat }, four ? 'separate-subroformer' : 'separate-demucs',
      separationSource, workerRoot, settings.modelRoot, preparationProgress,
      four ? '正在生成高质量四轨' : '正在生成基础分轨', signal,
      !four && this.runtime.getInfo().nativeSix ? fallbackSix : undefined
    )
    const encoded = await this.encodeWorkerStems(
      jobId,
      four ? FOUR_STEM_ORDER : LEGACY_STEM_ORDER,
      worker.result,
      preparedRoot,
      storageFormat,
      four ? '正在完成高质量四轨' : '正在完成基础分轨',
      signal, undefined, 1, undefined, true
    )
    const baseModelRevision = worker.result.result.modelRevision
    const published = await this.publishStems(settings.libraryRoot, songRoot, preparedRoot, encoded, signal, () => {
      if (native || four) {
        return this.database.publishBaseVersion(songId, jobId,
          four ? 'subroformer-base-perceptual-fp16-c0ac06e4' : 'htdemucs-6s-onnx-23b89985',
          worker.selected, encoded.stored, four ? 'four' : 'six')
      }
      const revision = typeof baseModelRevision === 'string' && /^bandbuddy-local-six:[0-9a-f]{64}$/.test(baseModelRevision)
        ? baseModelRevision : RUNTIME_VERSIONS.modelRevision
      return this.database.publishBaseSeparationAndQueueGuitar(songId, jobId, revision, worker.selected, encoded.stored, {
        sourceRelPath: payload.sourceRelPath,
        storageFormat,
        baseEncodingGain: encoded.encodingGain,
        targetDurationMs: encoded.targetDurationMs,
        guitarQuality: ('guitarQuality' in payload ? payload.guitarQuality : undefined) ?? 'high',
        retry: 0,
        enableGuitarSplitOnSuccess: payload.enableGuitarSplitOnSuccess ?? false
      })
    })
    // CPU-only and four-track versions are complete at publication. Refinements remain opt-in.
    if (!four && !native) {
      try {
        const input = this.database.versionFiles(songId, published.separationId).find(stem => stem.type === 'vocals')
        if (input && !signal.aborted) {
          const hash = await this.fileHash(this.paths.resolveLibraryPath(settings.libraryRoot, input.relPath), signal)
          if (!signal.aborted) this.database.queueVocalSplit(songId, hash, payload.vocalModelId ?? VOCAL_SEPARATION_PROFILES.fast.modelId, storageFormat, false, published.activated ? undefined : published.separationId)
        }
      } catch (error) {
        if (!signal.aborted) this.logger.warn('optional vocal split queue failed; base stems remain ready', error)
      }
    }
    this.changed()
    await this.cleanupDirectory(taskRoot)
    const song = this.database.getSong(songId)
    this.notify(published.activated ? (four ? '高质量四轨完成' : '基础分轨完成') : '新版本已生成，原分轨保留', `${song?.title ?? 'BandBuddy'} 已可进入练习室`)
  }

  private async fileHash(file: string, signal: AbortSignal): Promise<string> {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
    return hash.digest('hex')
  }

  private async runVocalSplit(jobId: string, songId: string, payload: VocalSplitJobPayload, signal: AbortSignal): Promise<void> {
    const settings = this.database.getSettings()
    this.database.assertVocalSplitInput(songId, payload)
    const source = this.paths.resolveLibraryPath(settings.libraryRoot, payload.sourceRelPath)
    if (await this.fileHash(source, signal) !== payload.inputSha256) throw new Error('STALE_VOCAL_SPLIT')
    const songRoot = this.paths.songDirectory(settings.libraryRoot, songId)
    const taskRoot = path.join(songRoot, '.tasks', jobId), workerRoot = path.join(taskRoot, 'worker'), preparedRoot = path.join(taskRoot, 'prepared')
    mkdirSync(workerRoot, { recursive: true }); mkdirSync(preparedRoot, { recursive: true })
    try {
      this.setJobState(jobId, 'preparing', '准备主唱与和声模型', .01)
      await prepareVocalModel(this.paths, settings.modelRoot, payload.modelId, settings.network, signal, progress => {
        this.reportProgress(jobId, 'preparing', '正在下载并校验人声细分模型', Math.min(.08, .01 + (progress.received / Math.max(1, progress.total ?? 1)) * .07))
      })
      const input = path.join(taskRoot, 'vocals.wav')
      await this.media.decodeAudio(source, path.join(taskRoot, 'vocals.part.wav'), input, signal)
      const worker = await this.runStemWorker(jobId, payload, 'separate-vocals', input, workerRoot, settings.modelRoot, .08, '正在细分主唱与和声', signal)
      const frames = worker.result.result.frames
      if (typeof frames !== 'number' || !Number.isSafeInteger(frames) || frames <= 0) throw new Error('INVALID_VOCAL_FRAME_COUNT')
      const encoded = await this.encodeWorkerStems(jobId, VOCAL_SPLIT_STEMS, worker.result, preparedRoot, payload.storageFormat, '正在保存主唱与和声', signal, frames / 44.1, 1, frames, true)
      // The vocal input was decoded from a gain-limited parent. Compensate
      // that gain in addition to the headroom used for the child encodes.
      const parentGain = this.database.versionFiles(songId, payload.baseSeparationId).find(file => file.id === payload.inputStemId)?.encodingGain ?? 1
      for (const stem of encoded.stored) stem.encodingGain = (stem.encodingGain ?? 1) * parentGain
      const decoded: string[] = []
      for (const stem of VOCAL_SPLIT_STEMS) {
        const target = path.join(taskRoot, `${stem}.decoded.wav`)
        await this.media.decodeAudio(path.join(preparedRoot, `${stem}.${encoded.extension}`), target + '.part.wav', target, signal)
        decoded.push(target)
      }
      const verified = await this.runtime.runWorker(['verify-vocals', '--input', input, '--lead', decoded[0]!, '--backing', decoded[1]!, '--gain', String(encoded.encodingGain), '--storage-format', payload.storageFormat], signal)
      if (verified.code !== 0) throw new Error(verified.error ?? 'VOCAL_ENCODING_VERIFY_FAILED')
      signal.throwIfAborted()
      this.database.assertVocalSplitInput(songId, payload)
      if (await this.fileHash(source, signal) !== payload.inputSha256) throw new Error('STALE_VOCAL_SPLIT')
      const { files: _files, stats: _stats, ...inference } = worker.result.result
      const result = await this.publishStems(settings.libraryRoot, songRoot, preparedRoot, encoded, signal, () =>
        this.database.completeVocalSplit(songId, jobId, payload, encoded.stored, {
          ...inference, encodingGain: encoded.encodingGain, storageFormat: payload.storageFormat, encodedVerification: verified.result
        }))
      this.changed(); this.libraryChanged(); if (!payload.candidate) this.vocalSplitCompleted(result)
      this.notify('主唱与和声已就绪', this.database.getSong(songId)?.title ?? 'BandBuddy')
    } finally {
      await this.cleanupDirectory(taskRoot)
    }
  }

  private async runGuitarSplit(jobId: string, songId: string, payload: GuitarSplitJobPayload, signal: AbortSignal): Promise<void> {
    const settings = this.database.getSettings()
    const guitarQuality = ('guitarQuality' in payload ? payload.guitarQuality : undefined) ?? 'high'
    const source = this.paths.resolveLibraryPath(settings.libraryRoot, payload.sourceRelPath)
    const songRoot = this.paths.songDirectory(settings.libraryRoot, songId)
    const taskRoot = path.join(songRoot, '.tasks', jobId)
    const workerRoot = path.join(taskRoot, 'worker')
    const preparedRoot = path.join(taskRoot, 'prepared')
    mkdirSync(workerRoot, { recursive: true })
    mkdirSync(preparedRoot, { recursive: true })
    let separationSource = source
    const videoSource = isVideoSource(source)
    if (videoSource) {
      this.setJobState(jobId, 'preparing', '正在提取视频音频', 0.01)
      this.changed()
      separationSource = path.join(taskRoot, 'video-audio.wav')
      await this.media.extractVideoAudio(source, path.join(taskRoot, 'video-audio.part.wav'), separationSource, signal)
    } else {
      this.setJobState(jobId, 'preparing', '正在解码音频', 0.01)
      this.changed()
      separationSource = path.join(taskRoot, 'source-audio.wav')
      await this.media.decodeAudio(source, path.join(taskRoot, 'source-audio.part.wav'), separationSource, signal)
    }
    if (signal.aborted) throw new Error('JOB_CANCELLED')
    const preparationProgress = videoSource ? 0.08 : 0.01
    const worker = await this.runStemWorker(
      jobId,
      payload,
      'separate-guitar',
      separationSource,
      workerRoot,
      settings.modelRoot,
      preparationProgress,
      guitarQuality === 'fast' ? '正在极速细分吉他轨（预览质量）' : '正在细分吉他轨',
      signal
    )
    const encoded = await this.encodeWorkerStems(
      jobId,
      GUITAR_SPLIT_STEMS,
      worker.result,
      preparedRoot,
      payload.storageFormat,
      '正在完成吉他细分',
      signal,
      payload.targetDurationMs,
      payload.baseEncodingGain,
      this.database.versionFiles(songId, payload.baseSeparationId).find(stem => stem.type === 'guitar')?.numFrames, true
    )
    await this.publishStems(settings.libraryRoot, songRoot, preparedRoot, encoded, signal, () => this.database.completeGuitarSplit(
      songId,
      jobId,
      payload,
      `${RUNTIME_VERSIONS.modelRevision}:guitar-${guitarQuality}`,
      worker.selected,
      encoded.stored
    ))
    this.changed()
    await this.cleanupDirectory(taskRoot)
    if (!payload.candidate) this.guitarSplitCompleted(songId)
    this.notify('吉他分轨完成', this.database.getSong(songId)?.title ?? 'BandBuddy')
  }

  private async runStemWorker(
    jobId: string,
    payload: SeparationPayload | GuitarSplitJobPayload | VocalSplitJobPayload,
    command: 'separate-demucs' | 'separate-subroformer' | 'separate-guitar' | 'separate-vocals',
    source: string,
    workerRoot: string,
    modelRoot: string,
    preparationProgress: number,
    phase: string,
    signal: AbortSignal,
    fallbackSix?: () => Promise<{ result: Awaited<ReturnType<RuntimeManager['runWorker']>>; selected: 'cpu' }>
  ): Promise<{
    result: Awaited<ReturnType<RuntimeManager['runWorker']>>
    selected: 'cuda' | 'mps' | 'cpu'
  }> {
    let selected = payload.deviceOverride ?? this.runtime.getInfo().selectedDevice
    let workerErrorCode: string | null = null
    // The user can enable a pending refinement while a worker is running.
    // Preserve that choice when persisting a recovery attempt.
    const persistRecovery = (updates: Pick<SeparationPayload, 'deviceOverride' | 'retry' | 'environmentRepairs'>): void => {
      const latest = this.database.getJob(jobId)?.payload
      payload = { ...payload, ...(latest as object), ...updates }
      this.database.updateJobPayload(jobId, payload)
    }
    const execute = async (): Promise<Awaited<ReturnType<RuntimeManager['runWorker']>>> => {
      signal.throwIfAborted()
      workerErrorCode = null
      this.setJobState(jobId, 'preparing', phase, preparationProgress)
      this.changed()
      const workerArgs = [
        command, '--input', source, '--output', workerRoot, '--model-root', modelRoot, '--device', selected
      ]
      if (command === 'separate-demucs' && 'storageFormat' in payload && payload.storageFormat === 'flac24') {
        workerArgs.push('--practice-dir', path.join(workerRoot, `playback-${randomUUID()}`))
      }
      if (command === 'separate-vocals') workerArgs.push('--model-id', (payload as VocalSplitJobPayload).modelId)
      if (command === 'separate-guitar') {
        workerArgs.push('--quality', ('guitarQuality' in payload ? payload.guitarQuality : undefined) ?? 'high')
      }
      const result = await this.runtime.runWorker(workerArgs, signal, 0, (message) => {
        if (message.type === 'error') workerErrorCode = String(message.code ?? 'WORKER_FAILED')
        if (message.type === 'progress') {
          const workerProgress = typeof message.progress === 'number' ? message.progress : 0
          const stage = String(message.stage ?? 'separating')
          const status = stage === 'preparing' ? 'preparing' : stage === 'postprocessing' ? 'postprocessing' : 'separating'
          this.reportProgress(
            jobId,
            status,
            stage === 'postprocessing' ? `正在完成${phase.replace('正在', '')}` : phase,
            Math.min(0.82, preparationProgress + workerProgress * (0.82 - preparationProgress))
          )
        }
      })
      diagnostics.record({ component: 'task', stage: command, jobId, diagnosticId: result.diagnosticId, result: result.code === 0 ? 'passed' : 'failed', details: { device: selected, failure: result.failure ?? result.error } })
      return result
    }

    let result = await execute()
    const environmentFailure = /PYTHON_MISSING|MODEL_.*(?:MISSING|HASH|SIZE|INVALID)|DEPENDENCIES_INCOMPLETE|DLL|WinError|WINDOWS_NATIVE|3221225781|3221225794|3221225477|-1073741819/i.test([workerErrorCode, result.error, result.failure?.code].join(':'))
    if (result.code !== 0 && !signal.aborted && fallbackSix &&
        (environmentFailure || fallbackComputeDevice(selected, process.platform, workerErrorCode))) {
      diagnostics.record({ component: 'compute', stage: 'native-six-fallback', jobId, diagnosticId: result.diagnosticId, result: 'retrying-cpu' })
      return fallbackSix()
    }
    if (result.code !== 0 && !(command === 'separate-vocals' && /VOCAL_(MODEL|CONFIG)/.test(workerErrorCode ?? result.error ?? '')) && !signal.aborted && (payload.environmentRepairs ?? 0) < 1
      && environmentFailure) {
      persistRecovery({ environmentRepairs: 1 })
      this.setJobState(jobId, 'preparing', '正在恢复分轨组件，任务会自动继续', preparationProgress)
      const nativeFailure = /DLL|WinError|WINDOWS_NATIVE|3221225781|3221225794|3221225477|-1073741819/i.test(result.error ?? '')
      const repaired = await this.runtime.recoverWorker?.(nativeFailure && selected !== 'cpu')
      if (!repaired) throw new DiagnosticError('RUNTIME_RECOVERY_PENDING', '环境恢复尚未完成，原任务等待处理', { originalDiagnosticId: result.diagnosticId }, result.failure ?? result.error)
      signal.throwIfAborted()
      selected = this.runtime.getInfo().selectedDevice
      await rm(workerRoot, { recursive: true, force: true }); mkdirSync(workerRoot, { recursive: true })
      result = await execute()
    }
    let fallback = fallbackComputeDevice(selected, process.platform, workerErrorCode)
    while (result.code !== 0 && fallback && !signal.aborted) {
      selected = fallback
      diagnostics.record({ component: 'compute', stage: 'task-cpu-fallback', jobId, diagnosticId: result.diagnosticId, result: 'retrying-cpu', details: { cause: result.failure ?? result.error, quality: 'guitarQuality' in payload ? payload.guitarQuality : undefined } })
      persistRecovery({
        deviceOverride: selected,
        retry: (payload.retry ?? 0) + 1
      })
      this.setJobState(jobId, 'preparing', '正在验证独立 CPU 环境', 0.02)
      if (!await this.runtime.recoverWorker?.(true)) throw new DiagnosticError('RUNTIME_RECOVERY_PENDING', '兼容 CPU 环境尚未通过验证，原任务等待处理', { diagnosticId: result.diagnosticId }, result.failure ?? result.error)
      await rm(workerRoot, { recursive: true, force: true })
      mkdirSync(workerRoot, { recursive: true })
      result = await execute()
      fallback = fallbackComputeDevice(selected, process.platform, workerErrorCode)
    }
    if (signal.aborted) throw new Error('JOB_CANCELLED')
    if (result.code !== 0) throw new DiagnosticError(workerErrorCode ?? result.failure?.code ?? 'SEPARATION_FAILED', result.error ?? '分轨进程未完成', { diagnosticId: result.diagnosticId, selectedDevice: selected }, result.failure)
    return { result, selected }
  }

  private async encodeWorkerStems(
    jobId: string,
    stems: readonly StemType[],
    result: Awaited<ReturnType<RuntimeManager['runWorker']>>,
    preparedRoot: string,
    storageFormat: StemStorageFormat,
    phase: string,
    signal: AbortSignal,
    requestedDurationMs?: number,
    gainLimit = 1,
    exactFrames?: number,
    compensateGain = false
  ): Promise<{
    stored: StoredStemInput[]
    targetDurationMs: number
    encodingGain: number
    extension: 'flac' | 'mp3'
  }> {
    const files = result.result.files as Partial<Record<StemType, string>> | undefined
    if (!files || !stems.every((stem) => typeof files[stem] === 'string' && existsSync(files[stem]))) {
      throw new Error('INCOMPLETE_STEM_OUTPUT')
    }
    const workerStats = result.result.stats as Partial<Record<StemType, { peak?: unknown }>> | undefined
    if (!workerStats || !stems.every((stem) => {
      const peak = workerStats[stem]?.peak
      return typeof peak === 'number' && Number.isFinite(peak) && peak >= 0
    })) throw new Error('INVALID_STEM_PEAKS')
    const maximumPeak = Math.max(...stems.map((stem) => workerStats[stem]!.peak as number))
    const ceiling = stems.includes('lead_vocals') && storageFormat === 'mp3_320' ? .95 : .999
    const safeGain = maximumPeak > ceiling ? ceiling / maximumPeak : 1
    const encodingGain = Math.min(safeGain, gainLimit)
    const extension = storageFormat === 'flac24' ? 'flac' : 'mp3'
    this.setJobState(jobId, 'postprocessing', phase, 0.83)
    const declared = result.result.frames
    if (declared !== undefined) {
      if (typeof declared !== 'number' || !Number.isSafeInteger(declared) || declared <= 0
        || (result.result.sampleRate !== undefined && result.result.sampleRate !== 44100)
        || (result.result.channels !== undefined && result.result.channels !== 2)) throw new Error('INVALID_STEM_FORMAT')
      exactFrames ??= requestedDurationMs === undefined ? declared : Math.round(requestedDurationMs * 44.1)
    }
    const ready = result.result.practice as { version?: number; folder?: string; gain?: number; frames?: number; durationMs?: number } | undefined
    if (ready && storageFormat === 'flac24' && stems === LEGACY_STEM_ORDER) {
      const frames = result.result.frames
      if (typeof frames !== 'number' || !Number.isSafeInteger(frames) || frames <= 0 ||
          ready.version !== 1 || typeof ready.folder !== 'string' || !/^playback-[0-9a-f-]{36}$/.test(ready.folder)) {
        throw new Error('INVALID_PRACTICE_FILES')
      }
      const durationMs = Math.floor((frames * 1000 + 22050) / 44100)
      const storedFrames = Math.floor((durationMs * 44100 + 500) / 1000) || frames
      if (ready.durationMs !== durationMs || ready.frames !== storedFrames ||
          typeof ready.gain !== 'number' || !Number.isFinite(ready.gain) || Math.abs(ready.gain - encodingGain) > 1e-10) {
        throw new Error('INVALID_PRACTICE_FILES')
      }
      const folder = path.join(path.dirname(files.vocals!), ready.folder)
      const stored = await Promise.all(stems.map(async (stem): Promise<StoredStemInput> => {
        const audio = path.join(folder, stem + '.flac')
        const probe = await this.media.probe(audio)
        const peaks = JSON.parse(await readFile(path.join(folder, stem + '.peaks.json'), 'utf8'))
        if (probe.sampleRate !== 44100 || probe.channels !== 2 || probe.durationMs !== durationMs ||
            peaks.version !== 1 || peaks.sampleRate !== 44100 || peaks.min?.length !== 1800 || peaks.max?.length !== 1800) {
          throw new Error(`STEM_FORMAT_VERIFY_FAILED:${stem}`)
        }
        return { id: randomUUID(), type: stem, relPath: '', peaksRelPath: null, durationMs,
          sampleRate: 44100, channels: 2, numFrames: ready.frames, encodingGain: compensateGain ? encodingGain : 1 }
      }))
      if (signal.aborted) throw new Error('JOB_CANCELLED')
      for (const stem of stems) {
        for (const file of [stem + '.flac', stem + '.peaks.json']) {
          await rename(path.join(folder, file), path.join(preparedRoot, file))
        }
      }
      return { stored, targetDurationMs: durationMs, encodingGain, extension }
    }
    const targetDurationMs = exactFrames !== undefined ? exactFrames / 44.1 : requestedDurationMs
      ?? Math.max(...(await Promise.all(stems.map(stem => this.media.probe(files[stem]!)))).map(probe => probe.durationMs))
    const stored: StoredStemInput[] = []
    for (let index = 0; index < stems.length; index += 1) {
      if (signal.aborted) throw new Error('JOB_CANCELLED')
      const stem = stems[index]!
      const finalStem = path.join(preparedRoot, `${stem}.${extension}`)
      const temporaryStem = path.join(preparedRoot, `${stem}.part.${extension}`)
      const peakFile = path.join(preparedRoot, `${stem}.peaks.json`)
      const probe = await this.media.normalize(files[stem]!, temporaryStem, finalStem, targetDurationMs, storageFormat, encodingGain, exactFrames, signal)
      if (probe.sampleRate !== 44_100 || probe.channels !== 2) throw new Error(`STEM_FORMAT_VERIFY_FAILED:${stem}`)
      await this.media.generatePeaks(finalStem, peakFile, probe.durationMs, 1800, signal)
      stored.push({
        numFrames: exactFrames, encodingGain: compensateGain ? encodingGain : 1,
        id: randomUUID(), type: stem, relPath: '', peaksRelPath: null,
        durationMs: exactFrames !== undefined ? exactFrames / 44.1 : probe.durationMs, sampleRate: probe.sampleRate ?? 44100, channels: probe.channels ?? 2
      })
      this.setJobState(jobId, 'postprocessing', phase, 0.83 + ((index + 1) / stems.length) * 0.16)
      this.changed()
    }
    return { stored, targetDurationMs, encodingGain, extension }
  }

  private async runNormalize(jobId: string, songId: string, payload: NormalizePayload, signal: AbortSignal): Promise<void> {
    const settings = this.database.getSettings()
    const songRoot = this.paths.songDirectory(settings.libraryRoot, songId)
    const taskRoot = path.join(songRoot, '.tasks', jobId)
    const preparedRoot = path.join(taskRoot, 'prepared')
    mkdirSync(preparedRoot, { recursive: true })
    const stored: StoredStemInput[] = []
    for (let index = 0; index < payload.files.length; index += 1) {
      if (signal.aborted) throw new Error('JOB_CANCELLED')
      const file = payload.files[index]!
      this.setJobState(jobId, 'postprocessing', `正在整理音轨 ${index + 1}/${payload.files.length} · ${file.name || file.type}`, index / payload.files.length)
      this.changed()
      const input = this.paths.resolveLibraryPath(settings.libraryRoot, file.relPath)
      const output = path.join(preparedRoot, `${file.type}.flac`)
      const probe = await this.media.normalize(input, path.join(preparedRoot, `${file.type}.part.flac`), output, payload.targetDurationMs, 'flac24', 1, undefined, signal)
      signal.throwIfAborted()
      const peakFile = path.join(preparedRoot, `${file.type}.peaks.json`)
      await this.media.generatePeaks(output, peakFile, probe.durationMs, 1800, signal)
      stored.push({
        id: randomUUID(), type: file.type, name: file.name, relPath: '', peaksRelPath: null,
        durationMs: probe.durationMs, sampleRate: probe.sampleRate ?? 44100, channels: probe.channels ?? 2
      })
    }
    await this.publishStems(settings.libraryRoot, songRoot, preparedRoot, { stored, extension: 'flac' }, signal, () =>
      this.database.activateSeparation(songId, jobId, 'imported-stems', 'cpu', stored))
    this.changed()
    await this.cleanupDirectory(taskRoot)
    this.notify('分轨导入完成', this.database.getSong(songId)?.title ?? 'BandBuddy')
  }

  private async handleFailure(job: JobRecord, error: unknown, cancelled: boolean): Promise<void> {
    const text = String(error)
    if (!cancelled && errorEvidence(error).code === 'RUNTIME_RECOVERY_PENDING') {
      const issue = diagnostics.report(error, 'separation', { component: 'task', stage: job.phase, jobId: job.id })
      this.setJobState(job.id, 'blockedRuntime', '等待组件就绪后自动继续', 0, 'RUNTIME_RECOVERY_PENDING', `诊断编号：${issue.diagnosticId}；${issue.message}`)
      return
    }
    const classified = classifyJobError(error, cancelled)
    const isCancelled = classified.cancelled
    const code = classified.code
    const issue = isCancelled ? null : diagnostics.report(error, job.type === 'separate' || job.type === 'guitarSplit' || job.type === 'vocalSplit' ? 'separation' : 'media', { component: 'task', stage: job.phase, jobId: job.id })
    this.setJobState(job.id, isCancelled ? 'cancelled' : 'failed', isCancelled ? '已取消' : issue?.message ?? this.humanError(code), 0, code, issue ? `诊断编号：${issue.diagnosticId}；${issue.message}` : text.slice(0, 1200))
    if (job.songId) {
      const settings = this.database.getSettings()
      const taskRoot = path.join(this.paths.songDirectory(settings.libraryRoot, job.songId), '.tasks', job.id)
      await rm(taskRoot, { recursive: true, force: true }).catch(() => undefined)
    }
    this.logger.error('job failed', { jobId: job.id, code, error: text })
    if (!isCancelled) this.notify('任务失败', issue?.message ?? this.humanError(code))
  }

  private humanError(code: string): string {
    if (code === 'CPU_OUT_OF_MEMORY') return '系统内存不足，请释放内存后重试'
    if (code === 'ACCELERATOR_OOM' || code === 'CUDA_OOM') return '加速设备内存不足，CPU 分轨也未能完成'
    if (code === 'FFMPEG_MISSING') return '音频工具缺失，请修复应用资源'
    if (code === 'VIDEO_AUDIO_EXTRACTION_FAILED') return '视频音频提取失败，请检查源文件后重试'
    if (code === 'VIDEO_PREPARATION_FAILED') return '视频转码失败，请检查源文件或磁盘空间后重试'
    if (code === 'NO_AUDIO_STREAM') return '视频中没有可分轨的音频'
    if (code === 'NO_VIDEO_STREAM' || code === 'INVALID_VIDEO_DURATION') return '视频画面或时长无效'
    if (code === 'MODEL_HASH_MISMATCH') return '分轨资源校验失败，请清理缓存后重试'
    if (code === 'DISK_FULL') return '磁盘空间不足'
    return '任务执行失败，可查看日志后重试'
  }

  private notify(title: string, body: string): void {
    if (Notification.isSupported()) new Notification({ title, body, silent: false }).show()
  }

  async cancel(jobId: string): Promise<void> {
    const job = this.database.getJob(jobId)
    if (!job || job.type === 'transcribe' || finishedStatuses.includes(job.status)) return
    if (this.active?.id === jobId) {
      this.setJobState(jobId, 'cancelling', '正在取消', job.progress)
      this.changed()
      this.active.controller.abort()
      return
    }
    if (['queued', 'blockedRuntime'].includes(job.status)) {
      this.setJobState(jobId, 'cancelled', '已取消', job.progress, 'CANCELLED', null)
      if (job.songId) this.libraryChanged()
    }
    this.changed()
  }

  async cancelSongJobs(songId: string): Promise<void> {
    const jobs = this.database.activeSongJobIds(songId)
    // A committed base may still be hashing vocals for the next task.
    if (this.active?.songId === songId && !jobs.includes(this.active.id)) {
      this.active.controller.abort()
    }
    await Promise.all(jobs.map(id => this.cancel(id)))
    const started = Date.now()
    while (this.active?.songId === songId) {
      if (Date.now() - started > 5_000) throw new Error('歌曲仍在处理中，请等任务停止后再删除。')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  retry(jobId: string, useCpu = false): void {
    const job = this.database.getJob(jobId)
    if (!job || job.type === 'transcribe' || !['failed', 'cancelled', 'interrupted'].includes(job.status)) return
    if (this.skipStaleRefinement(job)) return
    if (job.songId && (job.type === 'separate' || job.type === 'guitarSplit' || job.type === 'vocalSplit')
      && !(job.payload as GuitarSplitJobPayload).candidate && this.database.activeSeparationJob(job.songId, job.type)) return
    if (useCpu && (job.type === 'separate' || job.type === 'guitarSplit' || job.type === 'vocalSplit')) {
      const payload = job.payload as SeparationPayload | GuitarSplitJobPayload
      this.database.updateJobPayload(jobId, { ...payload, deviceOverride: 'cpu', retry: 0 })
    }
    this.database.retryJob(jobId)
    this.changed()
    if (job.songId) this.libraryChanged()
    this.kick()
  }

  interruptForExit(): void {
    if (this.stopping) return
    this.stopping = true
    this.progress.cancel()
    if (!this.active) return
    const job = this.database.getJob(this.active.id)
    this.active.controller.abort()
    if (job && !finishedStatuses.includes(job.status)) this.setJobState(job.id, 'interrupted', '应用退出，任务可重试', job.progress, 'APP_INTERRUPTED', '应用在任务完成前退出')
  }

  async shutdown(): Promise<void> {
    this.interruptForExit()
    await this.drainTask
  }
}
