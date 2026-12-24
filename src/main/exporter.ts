import type { ArsenalService } from './arsenal.js'
import type { RecordingPlaybackService } from './recording-playback.js'
import { constants, existsSync, lstatSync } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { dialog } from 'electron'
import {
  STEM_META,
  isStemVisible,
  stemPlaybackGain,
  type ExportFormat,
  type ExportRequest,
  type ExportResult
} from '@shared/domain.js'
import type { BandBuddyDatabase } from './database.js'
import type { Logger } from './logger.js'
import type { MediaService } from './media.js'
import type { AppPaths } from './paths.js'
import { runProcess } from './process.js'
import { buildAtempoChain, buildMixFilter } from './export-filter.js'
import type { SongDetail } from '@shared/domain.js'
import { renderPitchedStemBus } from './pitch-shift.js'
import { listeningTracks, mixSelection } from '@shared/practice-mix.js'

export { buildMixFilter } from './export-filter.js'

function outputArgs(format: ExportFormat): string[] {
  if (format === 'wav') return ['-c:a', 'pcm_s24le', '-ar', '44100', '-ac', '2']
  if (format === 'flac') return ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', '-ar', '44100', '-ac', '2']
  return ['-c:a', 'libmp3lame', '-b:a', '320k', '-ar', '44100', '-ac', '2']
}

function safeName(value: string): string {
  return value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 120) || 'BandBuddy'
}

export function exportedStemPitchSemitones(request: Pick<ExportRequest, 'applyPitchShift' | 'pitchSemitones'>, stemType: string): number {
  return request.applyPitchShift && stemType !== 'drums' ? request.pitchSemitones : 0
}

export function exportRecordings(song: Pick<SongDetail, 'recordingTracks' | 'recordingTakes'>, request: ExportRequest) {
  const ids = request.recordingTrackIds ?? (request.includeActiveTake ? song.recordingTracks.filter(track => track.activeTakeId).map(track => track.id) : [])
  return ids.map(id => {
    const track = song.recordingTracks.find(track => track.id === id)
    const take = song.recordingTakes.find(take => take.id === track?.activeTakeId && take.recordingTrackId === id)
    if (!track || !take) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
    return { track, take }
  })
}

interface ExportSnapshot {
  title: string
  durationMs: number
  practice: SongDetail['practice']
  files: ReturnType<BandBuddyDatabase['getActiveStemFiles']>
  recordings: ReturnType<typeof exportRecordings>
}

export type RenderRequest = ExportRequest & {
  snapshot?: {
    song: Pick<SongDetail, 'practice' | 'recordingTracks' | 'recordingTakes' | 'sourceFormat' | 'durationMs' | 'stems'>
    files: ReturnType<BandBuddyDatabase['getActiveStemFiles']>
    replacements: Record<string, string>
  }
}

const pathKey = (file: string): string => process.platform === 'linux' ? path.resolve(file) : path.resolve(file).normalize('NFC').toLowerCase()
function identity(file: string): string {
  const s = lstatSync(file, { bigint: true })
  if (!s.isFile()) throw new Error('请选择普通音频文件')
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/')
}

export interface ExportPayload {
  request: RenderRequest
  outputPaths: string[]
  snapshot?: ExportSnapshot
  outputPolicies?: Record<string, 'overwrite' | { numberFrom: string }>
}

function numberedPath(file: string, index: number): string {
  const extension = path.extname(file)
  return file.slice(0, file.length - extension.length) + ` (${index})${extension}`
}

async function publishExport(temporary: string, output: string, policy?: 'overwrite' | { numberFrom: string }): Promise<string> {
  if (policy === 'overwrite') {
    await rename(temporary, output)
    return output
  }
  let candidate = output
  for (let index = 2; index <= 10_000; index++) {
    try {
      try {
        await link(temporary, candidate)
      } catch (error) {
        // Some filesystems (e.g. exFAT) do not support hard links.
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        await copyFile(temporary, candidate, constants.COPYFILE_EXCL)
      }
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!policy) throw new Error(`EXPORT_DESTINATION_EXISTS:${candidate}`)
      candidate = numberedPath(policy.numberFrom, index)
    }
  }
  throw new Error('NO_AVAILABLE_EXPORT_NAME')
}

export class ExportService {
  arsenal?: ArsenalService
  recordingPlayback?: RecordingPlaybackService
  constructor(
    private readonly paths: AppPaths,
    private readonly database: BandBuddyDatabase,
    private readonly media: MediaService,
    private readonly logger: Logger,
    private readonly changed: () => void,
    private readonly kickJobs: () => void
  ) {}

  async choosePath(kind: 'stems' | 'mix', format: ExportFormat, songTitle: string): Promise<string | null> {
    if (kind === 'stems') {
      const selected = await dialog.showOpenDialog({ title: '选择音轨导出文件夹', properties: ['openDirectory', 'createDirectory'] })
      return selected.canceled ? null : selected.filePaths[0] ?? null
    }
    const selected = await dialog.showSaveDialog({
      title: '导出当前混音',
      defaultPath: `${safeName(songTitle)} - BandBuddy Mix.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }]
    })
    return selected.canceled ? null : selected.filePath ?? null
  }

  async start(request: ExportRequest): Promise<ExportResult> {
    const song = this.database.getSong(request.songId)
    if (!song) throw new Error('SONG_NOT_FOUND')
    if (!request.outputPath) throw new Error('EXPORT_PATH_REQUIRED')
    const effectiveRequest = structuredClone(request)
    const snapshot = this.capture(effectiveRequest, song)
    effectiveRequest.includeActiveTake = snapshot.recordings.length > 0
    // Validate the same inputs that the worker will use.
    if (effectiveRequest.kind === 'mix') this.mixInputs(effectiveRequest, snapshot)
    const { outputPaths, outputPolicies, replacements } = await this.planOutputPaths(effectiveRequest, song, snapshot)
    // Claim names after the last asynchronous dialog and enqueue without yielding.
    const claimed = new Set((this.database.pendingExportPaths?.() ?? []).map(pathKey))
    for (const [i, output] of outputPaths.entries()) {
      if (claimed.has(pathKey(output))) {
        const next = this.nextFreePath(output, claimed)
        if (request.overwriteMode === 'rename') outputPolicies[next] = { numberFrom: output }
        outputPaths[i] = next
      }
      claimed.add(pathKey(outputPaths[i]!))
    }
    const { practice, durationMs, files, recordings } = snapshot
    const render: RenderRequest = { ...effectiveRequest, snapshot: {
      song: { practice, durationMs, sourceFormat: song.sourceFormat, stems: song.stems,
        recordingTracks: recordings.map(r => r.track), recordingTakes: recordings.map(r => r.take) },
      files, replacements
    } }
    const payload: ExportPayload = { request: render, outputPaths, outputPolicies }
    const jobId = this.database.createJob('export', effectiveRequest.songId, 'queued', '等待导出', payload)
    this.changed()
    this.kickJobs()
    return { jobId, outputPaths }
  }

  private capture(request: ExportRequest, song: NonNullable<RenderRequest['snapshot']>['song'] & { title?: string },
    available = this.database.getActiveStemFiles(request.songId)): ExportSnapshot {
    const stemTypes = request.kind === 'mix' && song.sourceFormat !== 'existing-stems'
      ? request.stemTypes.filter((type) => isStemVisible(type, song.practice.guitarSplitEnabled, song.practice.vocalSplitEnabled))
      : request.stemTypes
    const files = stemTypes.map((type) => {
      const file = available.find((candidate) => candidate.type === type)
      if (!file) throw new Error('NO_STEMS_TO_EXPORT')
      return file
    })
    const recordings = exportRecordings(song, request)
    if (!files.length && !recordings.length) throw new Error('NO_STEMS_TO_EXPORT')
    const practice = { ...song.practice }
    if (request.kind === 'mix' && practice.listen && practice.listen !== 'mix' && practice.selectedStem) {
      practice.tracks = listeningTracks(practice)
      practice.listen = 'mix'
      for (const recording of recordings) recording.track = { ...recording.track, solo: false }
    }
    if (request.kind === 'mix' && song.sourceFormat !== 'existing-stems') {
      practice.tracks = practice.tracks.filter(({ stemType }) =>
        isStemVisible(stemType, practice.guitarSplitEnabled, practice.vocalSplitEnabled))
    }
    return structuredClone({ title: song.title ?? '', durationMs: song.durationMs, practice, files, recordings })
  }

  private mixInputs(request: ExportRequest, snapshot: ExportSnapshot) {
    if (request.includeActiveTake && snapshot.recordings.length === 0) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
    const available = snapshot.practice.tracks.flatMap((state) => {
      const file = snapshot.files.find((candidate) => candidate.type === state.stemType)
      return file ? [{ state, file }] : []
    })
    const { audible } = mixSelection([...available.map(input => input.state), ...snapshot.recordings.map(input => input.track)])
    const inputFiles = available.filter(({ state }) => audible(state))
    const audibleRecordings = snapshot.recordings.filter(({ track }) => audible(track))
    if (!this.recordingPlayback) {
      const rate = request.applyPlaybackRate ? request.playbackRate : 1
      if (audibleRecordings.some(({ take }) => Math.abs(rate - take.playbackRate) > 0.0001)) throw new Error('RECORDING_TAKE_SPEED_MISMATCH')
      const pitch = request.applyPitchShift ? request.pitchSemitones : 0
      if (audibleRecordings.some(({ take }) => (take.pitchSemitones ?? 0) !== pitch)) throw new Error('RECORDING_TAKE_PITCH_MISMATCH')
    }
    if (!inputFiles.length && !audibleRecordings.length) throw new Error('NO_AUDIBLE_TRACKS')
    return { inputFiles, audibleRecordings }
  }

  private nextFreePath(file: string, claimed = new Set<string>()): string {
    for (let index = 2; index < 10_000; index++) {
      const candidate = numberedPath(file, index)
      if (!claimed.has(pathKey(candidate)) && !existsSync(candidate)) return candidate
    }
    throw new Error('NO_AVAILABLE_EXPORT_NAME')
  }

  private async planOutputPaths(request: ExportRequest, song: SongDetail, snapshot: ExportSnapshot) {
    const directory = path.resolve(request.outputPath!)
    const proposed = request.kind === 'mix'
      ? [directory]
      : [...snapshot.files.map(({ type }, index) => {
          const name = song.stems.find((item) => item.type === type)?.name
          const label = name ? `${String(index + 1).padStart(2, '0')} ${safeName(name)}` : STEM_META[type].shortLabel
          return path.join(directory, `${safeName(snapshot.title)} - ${label}.${request.format}`)
        }), ...snapshot.recordings.map(({ track }, index) =>
          path.join(directory, `${safeName(snapshot.title)} - REC ${String(index + 1).padStart(2, '0')} ${safeName(track.name)}.${request.format}`))]
    if (request.alignedPack) proposed.push(path.join(directory, safeName(snapshot.title) + ' - session.json'))
    const replacements: Record<string, string> = {}
    const outputPolicies: NonNullable<ExportPayload['outputPolicies']> = {}
    const outputPaths: string[] = []
    for (const output of proposed) {
      let mode = request.overwriteMode
      let planned = output
      if (existsSync(output)) {
        const original = identity(output)
        if (mode === 'ask') {
          const answer = await dialog.showMessageBox({
            type: 'question', title: '文件已存在', message: path.basename(output),
            detail: '是否覆盖这个文件？', buttons: ['覆盖', '自动编号', '取消'], defaultId: 1, cancelId: 2
          })
          if (answer.response === 2) throw new Error('EXPORT_CANCELLED')
          mode = answer.response === 0 ? 'overwrite' : 'rename'
        }
        if (mode === 'rename') planned = this.nextFreePath(output)
        else replacements[output] = original
      }
      if (mode === 'rename') outputPolicies[planned] = { numberFrom: output }
      outputPaths.push(planned)
    }
    return { outputPaths, outputPolicies, replacements }
  }

  async run(
    request: RenderRequest,
    outputPaths: string[],
    signal: AbortSignal,
    onProgress: (progress: number, phase: string) => void,
    saved?: Pick<ExportPayload, 'snapshot' | 'outputPolicies'>
  ): Promise<void> {
    const ffmpeg = await this.media.tool('ffmpeg')
    if (!ffmpeg) throw new Error('FFMPEG_MISSING')
    const settings = this.database.getSettings()
    let snapshot = saved?.snapshot
    if (!snapshot) {
      const song = request.snapshot?.song ?? this.database.getSong(request.songId)
      if (!song) throw new Error('SONG_NOT_FOUND')
      snapshot = this.capture(request, song, request.snapshot?.files)
    }
    const { files, recordings: activeRecordings, practice, durationMs } = snapshot
    const expectedFiles = request.kind === 'mix' ? 1 : files.length + activeRecordings.length + Number(!!request.alignedPack)
    if (outputPaths.length !== expectedFiles) throw new Error('EXPORT_INPUTS_CHANGED')
    const staged: Array<{ temporary: string; output: string }> = []
    const scratch = new Set<string>()
    const stageOutput = async (output: string): Promise<string> => {
      await mkdir(path.dirname(output), { recursive: true })
      const directory = await mkdtemp(path.join(path.dirname(output), '.bandbuddy-export-'))
      scratch.add(directory)
      const temporary = path.join(directory, path.basename(output))
      staged.push({ temporary, output })
      return temporary
    }
    const cleanup = () => Promise.allSettled([...scratch].map(dir => rm(dir, { recursive: true, force: true })))
    const writeOutput = async (output: string, args: string[], onStdoutLine?: (line: string) => void): Promise<void> => {
      signal.throwIfAborted()
      const temporary = await stageOutput(output)
      const result = await runProcess(ffmpeg, [...args, temporary], { signal, onStdoutLine })
      if (signal.aborted) throw new Error('EXPORT_CANCELLED')
      if (result.code !== 0) throw new Error(`EXPORT_FAILED:${result.stderr.slice(-800)}`)
    }
    const policyFor = (output: string) => {
      if (request.snapshot?.replacements[output]) return 'overwrite'
      if (saved?.outputPolicies) return saved.outputPolicies[output]
      if (request.overwriteMode === 'rename') return { numberFrom: output }
      return !request.snapshot && request.overwriteMode === 'overwrite' ? 'overwrite' : undefined
    }
    const validate = (output: string) => {
      const previous = request.snapshot?.replacements[output]
      if (previous) {
        if (!existsSync(output) || identity(output) !== previous) throw new Error('目标文件已变化，请重新选择导出位置')
      } else if (existsSync(output) && (!policyFor(output) || request.alignedPack)) {
        throw new Error(`EXPORT_DESTINATION_EXISTS:${output}`)
      }
    }
    const publish = async () => {
      // Validate the entire batch before touching any destination. Check
      // replacement identity again immediately before committing each file.
      for (const { output } of staged) validate(output)
      signal.throwIfAborted()
      const published: string[] = []
      for (const { temporary, output } of staged) {
        validate(output)
        const policy = policyFor(output)
        published.push(await publishExport(temporary, output, request.alignedPack && policy !== 'overwrite' ? undefined : policy))
      }
      return published
    }

    if (request.kind === 'stems') {
      const effectivePitch = request.applyPitchShift ? request.pitchSemitones : 0
      const frames = files.find(file => file.numFrames && Math.abs(file.numFrames / 44.1 - durationMs) < 1)?.numFrames
        ?? Math.round(durationMs * 44.1)
      const align = request.alignedPack ? ['aresample=44100', `apad=whole_len=${frames}`, `atrim=end_sample=${frames}`] : []
      let stemPitchRoot: string | null = null
      try {
        if (activeRecordings.length || (effectivePitch !== 0 && files.some((file) => file.type !== 'drums'))) {
          stemPitchRoot = await mkdtemp(path.join(this.paths.cacheRoot, 'export-stems-pitch-'))
        }
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]!
          const output = outputPaths[index]!
          const source = this.paths.resolveLibraryPath(settings.libraryRoot, file.relPath)
          let input = source
          if (stemPitchRoot && exportedStemPitchSemitones(request, file.type) !== 0) {
            onProgress(index / (files.length + activeRecordings.length), `正在为 ${STEM_META[file.type].shortLabel} 应用 Signalsmith 升降调`)
            input = await renderPitchedStemBus({
              paths: this.paths,
              ffmpeg,
              stems: [{ path: source, gainDb: 0 }],
              startPositionMs: 0,
              endPositionMs: file.durationMs,
              playbackRate: 1,
              sampleRate: 44_100,
              semitones: effectivePitch,
              unpitchedPath: path.join(stemPitchRoot, `${file.type}-input.wav`),
              pitchedPath: path.join(stemPitchRoot, `${file.type}-pitched.wav`),
              signal
            }) ?? source
          }
          await writeOutput(output, [
            '-n', '-v', 'error', '-i', input,
            '-map_metadata', '-1', '-vn',
            '-af', [`volume=${stemPlaybackGain(file)}`, ...(request.applyPlaybackRate ? buildAtempoChain(request.playbackRate) : []), ...align].join(','),
            ...outputArgs(request.format)
          ])
          onProgress((index + 1) / (files.length + activeRecordings.length), `已准备 ${STEM_META[file.type].shortLabel}`)
        }
        for (let index = 0; index < activeRecordings.length; index++) {
          const { track, take } = activeRecordings[index]!
          if (!this.recordingPlayback) throw new Error('RECORDING_PLAYBACK_UNAVAILABLE')
          const source = await this.recordingPlayback.renderRange(take, durationMs,
            { ...practice, playbackRate: request.applyPlaybackRate ? request.playbackRate : 1, pitchSemitones: effectivePitch },
            track.effects, 44100, 0, durationMs, path.join(stemPitchRoot!, `${take.id}.wav`), signal)
          const output = outputPaths[files.length + index]!
          await writeOutput(output, ['-n', '-v', 'error', '-i', source, '-map_metadata', '-1', '-vn',
            '-af', [`volume=${track.gainDb}dB`, ...align].join(','), ...outputArgs(request.format)])
          onProgress((files.length + index + 1) / (files.length + activeRecordings.length), `已准备 ${track.name}`)
        }
        if (request.alignedPack) {
          const p = practice
          const manifest = {
            version: 1, sampleRate: 44100, frames, channels: 2, bits: 24,
            tempoBpm: p.metronomeBpm, beatOffsetMs: p.metronomeOffsetMs,
            markers: (p.segments ?? []).map(({ name, startMs, endMs }) => ({ name, startMs, endMs })),
            tracks: staged.map(({ output }, index) => ({
              file: path.basename(output), startFrame: 0,
              stem: files[index]?.type, take: activeRecordings[index - files.length]?.take.name
            }))
          }
          await writeFile(await stageOutput(outputPaths[staged.length]!), JSON.stringify(manifest, null, 2), { flag: 'wx', encoding: 'utf8' })
        }
        await publish()
        this.logger.info('stems exported', { songId: request.songId, count: files.length + activeRecordings.length, format: request.format, pitchSemitones: effectivePitch })
      } finally {
        await cleanup()
        if (stemPitchRoot) await rm(stemPitchRoot, { recursive: true, force: true })
      }
      return
    }

    const { inputFiles, audibleRecordings } = this.mixInputs(request, snapshot)
    const effectivePitch = request.applyPitchShift ? request.pitchSemitones : 0
    const output = outputPaths[0]!
    const expectedMs = request.applyLoopRange && request.loopStartMs !== null && request.loopEndMs !== null
      ? (request.loopEndMs - request.loopStartMs) / (request.applyPlaybackRate ? request.playbackRate : 1)
      : durationMs / (request.applyPlaybackRate ? request.playbackRate : 1)
    let pitchRoot: string | null = null
    try {
      const harmonicInputs = effectivePitch === 0
        ? []
        : inputFiles.filter(({ state }) => state.stemType !== 'drums')
      let pitchedBus: string | null = null
      if (harmonicInputs.length) {
        pitchRoot = await mkdtemp(path.join(this.paths.cacheRoot, 'export-pitch-'))
        onProgress(0.03, '正在应用 Signalsmith 升降调')
        pitchedBus = await renderPitchedStemBus({
          paths: this.paths,
          ffmpeg,
          stems: harmonicInputs.map(({ state, file }) => ({
            path: this.paths.resolveLibraryPath(settings.libraryRoot, file.relPath),
            gainDb: state.gainDb + 20 * Math.log10(stemPlaybackGain(file))
          })),
          startPositionMs: request.applyLoopRange ? request.loopStartMs ?? 0 : 0,
          endPositionMs: request.applyLoopRange ? request.loopEndMs ?? durationMs : durationMs,
          playbackRate: request.applyPlaybackRate ? request.playbackRate : 1,
          sampleRate: 44_100,
          semitones: effectivePitch,
          unpitchedPath: path.join(pitchRoot, 'harmonic-input.wav'),
          pitchedPath: path.join(pitchRoot, 'harmonic-pitched.wav'),
          signal
        })
      }
      const rawInputs = pitchedBus
        ? inputFiles.filter(({ state }) => state.stemType === 'drums')
        : inputFiles
      const inputs: string[] = []
      const mixTracks: Parameters<typeof buildMixFilter>[0]['tracks'] = []
      if (pitchedBus) {
        inputs.push('-i', pitchedBus)
        mixTracks.push({
          inputIndex: 0,
          state: { ...harmonicInputs[0]!.state, gainDb: 0, muted: false, solo: false },
          preprocessed: true
        })
      }
      rawInputs.forEach(({ state, file }) => {
        const inputIndex = mixTracks.length
        inputs.push('-i', this.paths.resolveLibraryPath(settings.libraryRoot, file.relPath))
        mixTracks.push({ inputIndex, state: { ...state, gainDb: state.gainDb + 20 * Math.log10(stemPlaybackGain(file)) } })
      })
      if (this.recordingPlayback && audibleRecordings.length && !pitchRoot) pitchRoot = await mkdtemp(path.join(this.paths.cacheRoot, 'export-recording-'))
      const renders = await Promise.allSettled(audibleRecordings.map(async ({ track, take }) => {
        const file = this.database.getRecordingTakeFile(take.id)
        if (!file) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
        if (this.recordingPlayback) {
          // Use the same placement, clock correction, pitch and effects as playback.
          return this.recordingPlayback.renderRange(take, durationMs,
            { ...practice, playbackRate: request.applyPlaybackRate ? request.playbackRate : 1, pitchSemitones: effectivePitch }, track.effects, 44100,
            request.applyLoopRange ? request.loopStartMs ?? 0 : 0, request.applyLoopRange ? request.loopEndMs ?? durationMs : durationMs,
            path.join(pitchRoot!, `recording-${take.id}.wav`), signal)
        }
        const source = this.paths.resolveLibraryPath(settings.libraryRoot, file.sourceRelPath)
        return this.arsenal?.render(source, track.effects, signal, request.applyLoopRange ? 0 : 10,
          { tempo: practice.metronomeBpm * take.playbackRate, positionMs: Math.max(0, take.startPositionMs / take.playbackRate + take.alignmentOffsetMs), beatOffsetMs: practice.metronomeOffsetMs / take.playbackRate }) ?? source
      }))
      const recordingInputs = audibleRecordings.map(({ track, take }, index) => {
        const render = renders[index]!
        if (render.status === 'rejected') throw render.reason
        const inputIndex = inputs.length / 2
        inputs.push('-i', render.value)
        return { track, take, inputIndex }
      })
      const filter = buildMixFilter({
        tracks: mixTracks,
        takes: recordingInputs.map(({ track, take, inputIndex }) => ({
          inputIndex,
          gainDb: track.gainDb,
          startPositionMs: take.startPositionMs,
          playbackRate: take.playbackRate,
          alignmentOffsetMs: take.alignmentOffsetMs,
          preprocessed: Boolean(this.recordingPlayback)
        })),
        masterGainDb: practice.masterGainDb,
        playbackRate: request.applyPlaybackRate ? request.playbackRate : null,
        loopStartMs: request.applyLoopRange ? request.loopStartMs : null,
        loopEndMs: request.applyLoopRange ? request.loopEndMs : null,
        sourceDurationMs: durationMs
      })
      await writeOutput(output, [
        '-n', '-v', 'error', ...inputs, '-filter_complex', filter, '-map', '[out]', '-map_metadata', '-1',
        ...outputArgs(request.format), '-progress', 'pipe:1', '-nostats'
      ], (line) => {
        const match = /^out_time_us=(\d+)$/.exec(line)
        if (match && expectedMs > 0) onProgress(Math.min(0.99, Number(match[1]) / 1000 / expectedMs), '正在混合与限制峰值')
      })
      const [published] = await publish()
      onProgress(1, '导出完成')
      this.logger.info('mix exported', { songId: request.songId, output: published, format: request.format, pitchSemitones: effectivePitch })
    } finally {
      await cleanup()
      if (pitchRoot) await rm(pitchRoot, { recursive: true, force: true })
    }
  }
}
