import { listeningTracks } from '@shared/practice-mix.js'
import type { ArsenalService } from './arsenal.js'
import type { RecordingPlaybackService } from './recording-playback.js'
import { constants, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { copyFile, writeFile, link, mkdtemp, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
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
function scratch(output: string): string {
  return path.join(path.dirname(output), '.bb-' + randomUUID() + path.extname(output))
}
async function publish(temporary: string, output: string, request: RenderRequest): Promise<void> {
  const replace = request.snapshot?.replacements[output]
  if (replace) {
    if (identity(output) !== replace) throw new Error('目标文件已变化，请重新选择导出位置')
    await rename(temporary, output)
    return
  }
  try { await link(temporary, output) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('目标文件已存在，请重新选择导出位置')
    // FAT/exFAT may not support hard links. The exclusive copy still rejects a late collision.
    await copyFile(temporary, output, constants.COPYFILE_EXCL)
  }
  await rm(temporary, { force: true }).catch(() => undefined)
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
    const current = this.database.getSong(request.songId)
    if (!current) throw new Error('SONG_NOT_FOUND')
    const song = request.kind === 'mix' && current.practice.listen && current.practice.listen !== 'mix' ? {
      ...current, practice: { ...current.practice, tracks: listeningTracks(current.practice), listen: 'mix' as const },
      recordingTracks: current.recordingTracks.map(track => ({ ...track, solo: false }))
    } : current
    if (!request.outputPath) throw new Error('EXPORT_PATH_REQUIRED')
    const effectiveRequest: ExportRequest = request.kind === 'mix'
      ? {
          ...request,
          stemTypes: request.stemTypes.filter((type) =>
            (song.sourceFormat === 'existing-stems' || isStemVisible(type, song.practice.guitarSplitEnabled, song.practice.vocalSplitEnabled))
          )
        }
      : { ...request }
    const activeRecordings = exportRecordings(song, effectiveRequest)
    if (!effectiveRequest.stemTypes.length && !activeRecordings.length) throw new Error('NO_STEMS_TO_EXPORT')
    if (effectiveRequest.stemTypes.some(type => !song.stems.some(stem => stem.type === type))) throw new Error('NO_STEMS_TO_EXPORT')
    effectiveRequest.includeActiveTake = activeRecordings.length > 0
    if (effectiveRequest.kind === 'mix') {
      if (effectiveRequest.includeActiveTake && activeRecordings.length === 0) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
      const hasSolo = song.practice.tracks.some((track) =>
        (song.sourceFormat === 'existing-stems' || isStemVisible(track.stemType, song.practice.guitarSplitEnabled, song.practice.vocalSplitEnabled)) && track.solo && !track.muted
      ) || (effectiveRequest.includeActiveTake && activeRecordings.some(({ track }) => track.solo && !track.muted))
      const states = song.practice.tracks.filter((track) => effectiveRequest.stemTypes.includes(track.stemType))
      const audibleStems = states.some((track) => !track.muted && (!hasSolo || track.solo))
      const audibleRecordings = effectiveRequest.includeActiveTake
        ? activeRecordings.filter(({ track }) => !track.muted && (!hasSolo || track.solo))
        : []
      if (!this.recordingPlayback && audibleRecordings.some(({ take }) => Math.abs((effectiveRequest.applyPlaybackRate ? effectiveRequest.playbackRate : 1) - take.playbackRate) > 0.0001)) {
        throw new Error('RECORDING_TAKE_SPEED_MISMATCH')
      }
      const effectivePitch = effectiveRequest.applyPitchShift ? effectiveRequest.pitchSemitones : 0
      if (!this.recordingPlayback && audibleRecordings.some(({ take }) => (take.pitchSemitones ?? 0) !== effectivePitch)) {
        throw new Error('RECORDING_TAKE_PITCH_MISMATCH')
      }
      if (!audibleStems && audibleRecordings.length === 0) throw new Error('NO_AUDIBLE_TRACKS')
    }
    const { practice, sourceFormat, durationMs, stems } = song
    const snapshot = {
      song: { practice, sourceFormat, durationMs, stems,
        recordingTracks: activeRecordings.map(r => r.track), recordingTakes: activeRecordings.map(r => r.take) },
      files: this.database.getActiveStemFiles(song.id),
      replacements: {} as Record<string, string>
    }
    const proposed = await this.planOutputPaths(effectiveRequest, song, snapshot.replacements)
    // Recheck after the last asynchronous dialog. No await between claiming names
    // and publishing the job into the persistent queue.
    const claimed = new Set((this.database.pendingExportPaths?.() ?? []).map(pathKey))
    const outputPaths = proposed.map(file => {
      const output = claimed.has(pathKey(file)) ? this.numberedPath(file, claimed) : file
      claimed.add(pathKey(output))
      return output
    })
    const jobId = this.database.createJob('export', effectiveRequest.songId, 'queued', '等待导出', { request: { ...effectiveRequest, snapshot }, outputPaths })
    this.changed()
    this.kickJobs()
    return { jobId, outputPaths }
  }

  private async planOutputPaths(request: ExportRequest, song: SongDetail, replacements: Record<string, string>): Promise<string[]> {
    if (!request.outputPath) return []
    const title = song.title
    const names = song.stems
    const proposed = request.kind === 'mix'
      ? [path.resolve(request.outputPath)]
      : [...request.stemTypes.map((stem, index) => {
          const name = names.find((item) => item.type === stem)?.name
          const label = name ? `${String(index + 1).padStart(2, '0')} ${safeName(name)}` : STEM_META[stem].shortLabel
          return path.join(path.resolve(request.outputPath!), `${safeName(title)} - ${label}.${request.format}`)
        }), ...exportRecordings(song, request).map(({ track }, index) =>
          path.join(path.resolve(request.outputPath!), `${safeName(title)} - REC ${String(index + 1).padStart(2, '0')} ${safeName(track.name)}.${request.format}`))]
    if (request.alignedPack) proposed.push(path.join(path.resolve(request.outputPath!), safeName(title) + ' - session.json'))
    const outputs: string[] = []
    for (const file of proposed) {
      let output = file
      if (existsSync(output)) {
        const previous = identity(output)
        if (request.overwriteMode === 'ask') {
          const answer = await dialog.showMessageBox({
            type: 'question', title: '文件已存在', message: path.basename(output),
            detail: '是否覆盖这个文件？', buttons: ['覆盖', '自动编号', '取消'], defaultId: 1, cancelId: 2
          })
          if (answer.response === 2) throw new Error('EXPORT_CANCELLED')
          if (answer.response === 1) output = this.numberedPath(output)
        } else if (request.overwriteMode === 'rename') output = this.numberedPath(output)
        if (output === file) replacements[file] = previous
      }
      outputs.push(output)
    }
    return outputs
  }

  private numberedPath(file: string, claimed = new Set<string>()): string {
    const extension = path.extname(file)
    const base = file.slice(0, -extension.length)
    for (let index = 2; index < 10_000; index += 1) {
      const candidate = `${base} (${index})${extension}`
      if (!claimed.has(pathKey(candidate)) && !existsSync(candidate)) return candidate
    }
    throw new Error('NO_AVAILABLE_EXPORT_NAME')
  }

  async run(
    request: RenderRequest,
    outputPaths: string[],
    signal: AbortSignal,
    onProgress: (progress: number, phase: string) => void
  ): Promise<void> {
    const ffmpeg = await this.media.tool('ffmpeg')
    if (!ffmpeg) throw new Error('FFMPEG_MISSING')
    const settings = this.database.getSettings()
    const song = request.snapshot?.song ?? this.database.getSong(request.songId)
    if (!song) throw new Error('SONG_NOT_FOUND')
    const allFiles = request.snapshot?.files ?? this.database.getActiveStemFiles(request.songId)
    const requestedStemTypes = request.kind === 'mix'
      ? request.stemTypes.filter((type) => (song.sourceFormat === 'existing-stems' || isStemVisible(type, song.practice.guitarSplitEnabled, song.practice.vocalSplitEnabled)))
      : request.stemTypes
    const files = requestedStemTypes.map((type) => allFiles.find((file) => file.type === type)).filter((file) => file !== undefined)
    const activeRecordings = exportRecordings(song, request)
    if (files.length !== requestedStemTypes.length) throw new Error('NO_STEMS_TO_EXPORT')
    if (!files.length && !activeRecordings.length) throw new Error('NO_STEMS_TO_EXPORT')

    if (request.kind === 'stems') {
      const effectivePitch = request.applyPitchShift ? request.pitchSemitones : 0
      const frames = allFiles.find(file => file.numFrames && Math.abs(file.numFrames / 44.1 - song.durationMs) < 1)?.numFrames
        ?? Math.round(song.durationMs * 44.1)
      const align = request.alignedPack ? [`aresample=44100`, `apad=whole_len=${frames}`, `atrim=end_sample=${frames}`] : []
      const staged: Array<{ temporary: string; output: string }> = []
      let stemPitchRoot: string | null = null
      try {
        if (activeRecordings.length || (effectivePitch !== 0 && files.some((file) => file.type !== 'drums'))) {
          stemPitchRoot = await mkdtemp(path.join(this.paths.cacheRoot, 'export-stems-pitch-'))
        }
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]!
          const output = outputPaths[index]!
          mkdirSync(path.dirname(output), { recursive: true })
          const temporary = scratch(output)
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
          let completed = false
          try {
            const result = await runProcess(ffmpeg, [
              '-n', '-v', 'error', '-i', input,
              '-map_metadata', '-1', '-vn',
              '-af', [`volume=${stemPlaybackGain(file)}`, ...(request.applyPlaybackRate ? buildAtempoChain(request.playbackRate) : []), ...align].join(','),
              ...outputArgs(request.format), temporary
            ], { signal })
            if (signal.aborted) throw new Error('EXPORT_CANCELLED')
            if (result.code !== 0) throw new Error(`EXPORT_FAILED:${result.stderr.slice(-800)}`)
            staged.push({ temporary, output })
            completed = true
            onProgress((index + 1) / (files.length + activeRecordings.length), `已准备 ${STEM_META[file.type].shortLabel}`)
          } finally {
            if (!completed) await rm(temporary, { force: true }).catch(() => undefined)
          }
        }
        for (let index = 0; index < activeRecordings.length; index++) {
          const { track, take } = activeRecordings[index]!
          if (!this.recordingPlayback) throw new Error('RECORDING_PLAYBACK_UNAVAILABLE')
          const source = await this.recordingPlayback.renderRange(take, song.durationMs,
            { ...song.practice, playbackRate: request.applyPlaybackRate ? request.playbackRate : 1, pitchSemitones: effectivePitch },
            track.effects, 44100, 0, song.durationMs, path.join(stemPitchRoot!, `${take.id}.wav`), signal)
          const output = outputPaths[files.length + index]!
          mkdirSync(path.dirname(output), { recursive: true })
          const temporary = scratch(output)
          try {
            const result = await runProcess(ffmpeg, ['-n', '-v', 'error', '-i', source, '-map_metadata', '-1', '-vn',
              '-af', [`volume=${track.gainDb}dB`, ...align].join(','), ...outputArgs(request.format), temporary], { signal })
            if (signal.aborted) throw new Error('EXPORT_CANCELLED')
            if (result.code !== 0) throw new Error(`EXPORT_FAILED:${result.stderr.slice(-800)}`)
            staged.push({ temporary, output })
          } catch (error) { await rm(temporary, { force: true }); throw error }
          onProgress((files.length + index + 1) / (files.length + activeRecordings.length), `已准备 ${track.name}`)
        }
        if (request.alignedPack) {
          const output = outputPaths[staged.length]!, temporary = scratch(output)
          const p = song.practice
          const manifest = {
            version: 1, sampleRate: 44100, frames, channels: 2, bits: 24,
            tempoBpm: p.metronomeBpm, beatOffsetMs: p.metronomeOffsetMs,
            markers: (p.segments ?? []).map(({ name, startMs, endMs }) => ({ name, startMs, endMs })),
            tracks: staged.map(({ output }, index) => ({
              file: path.basename(output), startFrame: 0,
              stem: files[index]?.type, take: activeRecordings[index - files.length]?.take.name
            }))
          }
          await writeFile(temporary, JSON.stringify(manifest, null, 2), { flag: 'wx', encoding: 'utf8' })
          staged.push({ temporary, output })
        }
        // Validate the complete batch before publishing any result. A cancelled
        // render cannot expose a half-rendered set or overwrite an earlier mix.
        for (const { output } of staged) {
          const original = request.snapshot?.replacements[output]
          if (original ? identity(output) !== original : existsSync(output)) throw new Error('导出目标已变化，请重新选择位置')
        }
        signal.throwIfAborted()
        for (const { temporary, output } of staged) await publish(temporary, output, request)
        this.logger.info('stems exported', { songId: request.songId, count: files.length + activeRecordings.length, format: request.format, pitchSemitones: effectivePitch })
      } finally {
        await Promise.allSettled(staged.map(({ temporary }) => rm(temporary, { force: true })))
        if (stemPitchRoot) await rm(stemPitchRoot, { recursive: true, force: true })
      }
      return
    }

    if (request.includeActiveTake && activeRecordings.length === 0) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
    const hasSolo = song.practice.tracks.some((track) =>
      (song.sourceFormat === 'existing-stems' || isStemVisible(track.stemType, song.practice.guitarSplitEnabled, song.practice.vocalSplitEnabled)) && track.solo && !track.muted
    )
      || (request.includeActiveTake && activeRecordings.some(({ track }) => track.solo && !track.muted))
    const audibleStates = song.practice.tracks.filter((state) =>
      requestedStemTypes.includes(state.stemType)
      && (song.sourceFormat === 'existing-stems' || isStemVisible(state.stemType, song.practice.guitarSplitEnabled, song.practice.vocalSplitEnabled))
      && !state.muted
      && (!hasSolo || state.solo)
    )
    const audibleRecordings = activeRecordings.filter(({ track }) => !track.muted && (!hasSolo || track.solo))
    if (!this.recordingPlayback && audibleRecordings.some(({ take }) => Math.abs((request.applyPlaybackRate ? request.playbackRate : 1) - take.playbackRate) > 0.0001)) {
      throw new Error('RECORDING_TAKE_SPEED_MISMATCH')
    }
    const effectivePitch = request.applyPitchShift ? request.pitchSemitones : 0
    if (!this.recordingPlayback && audibleRecordings.some(({ take }) => (take.pitchSemitones ?? 0) !== effectivePitch)) {
      throw new Error('RECORDING_TAKE_PITCH_MISMATCH')
    }
    if (!audibleStates.length && !audibleRecordings.length) throw new Error('NO_AUDIBLE_TRACKS')
    const inputFiles = audibleStates.map((state) => ({ state, file: files.find((candidate) => candidate.type === state.stemType) })).filter((entry) => entry.file !== undefined)
    if (!inputFiles.length && !audibleRecordings.length) throw new Error('NO_AUDIBLE_TRACKS')
    const output = outputPaths[0]!
    mkdirSync(path.dirname(output), { recursive: true })
    const temporary = scratch(output)
    const expectedMs = request.applyLoopRange && request.loopStartMs !== null && request.loopEndMs !== null
      ? (request.loopEndMs - request.loopStartMs) / (request.applyPlaybackRate ? request.playbackRate : 1)
      : song.durationMs / (request.applyPlaybackRate ? request.playbackRate : 1)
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
            path: this.paths.resolveLibraryPath(settings.libraryRoot, file!.relPath),
            gainDb: state.gainDb + 20 * Math.log10(stemPlaybackGain(file))
          })),
          startPositionMs: request.applyLoopRange ? request.loopStartMs ?? 0 : 0,
          endPositionMs: request.applyLoopRange ? request.loopEndMs ?? song.durationMs : song.durationMs,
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
        inputs.push('-i', this.paths.resolveLibraryPath(settings.libraryRoot, file!.relPath))
        mixTracks.push({ inputIndex, state: { ...state, gainDb: state.gainDb + 20 * Math.log10(stemPlaybackGain(file)) } })
      })
      if (this.recordingPlayback && audibleRecordings.length && !pitchRoot) pitchRoot = await mkdtemp(path.join(this.paths.cacheRoot, 'export-recording-'))
      const wetRecordings = await Promise.all(audibleRecordings.map(async ({track,take}) => {
        const file=this.database.getRecordingTakeFile(take.id)
        if(!file) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
        const source=this.paths.resolveLibraryPath(settings.libraryRoot,file.sourceRelPath)
        if (this.recordingPlayback) {
          // Use the same placement, clock correction, pitch and effects as playback.
          return this.recordingPlayback.renderRange(take, song.durationMs,
            { ...song.practice, playbackRate: request.applyPlaybackRate ? request.playbackRate : 1, pitchSemitones: effectivePitch }, track.effects, 44100,
            request.applyLoopRange ? request.loopStartMs ?? 0 : 0, request.applyLoopRange ? request.loopEndMs ?? song.durationMs : song.durationMs,
            path.join(pitchRoot!, `recording-${take.id}.wav`), signal)
        }
        return this.arsenal?.render(source,track.effects,signal,request.applyLoopRange?0:10,
          { tempo: song.practice.metronomeBpm * take.playbackRate, positionMs: Math.max(0, take.startPositionMs / take.playbackRate + take.alignmentOffsetMs), beatOffsetMs: song.practice.metronomeOffsetMs / take.playbackRate }) ?? source
      }))
      const recordingInputs = audibleRecordings.map(({ track, take }) => {
        const takeFile = this.database.getRecordingTakeFile(take.id)
        if (!takeFile) throw new Error('ACTIVE_RECORDING_TAKE_MISSING')
        const inputIndex = inputs.length / 2
        inputs.push('-i', wetRecordings[audibleRecordings.findIndex(entry => entry.take.id === take.id)]!)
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
        masterGainDb: song.practice.masterGainDb,
        playbackRate: request.applyPlaybackRate ? request.playbackRate : null,
        loopStartMs: request.applyLoopRange ? request.loopStartMs : null,
        loopEndMs: request.applyLoopRange ? request.loopEndMs : null,
        sourceDurationMs: song.durationMs
      })
      let completed = false
      try {
        const result = await runProcess(ffmpeg, [
          '-n', '-v', 'error', ...inputs, '-filter_complex', filter, '-map', '[out]', '-map_metadata', '-1',
          ...outputArgs(request.format), '-progress', 'pipe:1', '-nostats', temporary
        ], {
          signal,
          onStdoutLine: (line) => {
            const match = /^out_time_us=(\d+)$/.exec(line)
            if (match && expectedMs > 0) onProgress(Math.min(0.99, Number(match[1]) / 1000 / expectedMs), '正在混合与限制峰值')
          }
        })
        if (signal.aborted) throw new Error('EXPORT_CANCELLED')
        if (result.code !== 0) throw new Error(`EXPORT_FAILED:${result.stderr.slice(-800)}`)
        await publish(temporary, output, request)
        completed = true
        onProgress(1, '导出完成')
        this.logger.info('mix exported', { songId: request.songId, output, format: request.format, pitchSemitones: effectivePitch })
      } finally {
        if (!completed) await rm(temporary, { force: true }).catch(() => undefined)
      }
    } finally {
      if (pitchRoot) await rm(pitchRoot, { recursive: true, force: true })
    }
  }
}
