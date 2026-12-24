import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync } from 'node:fs'
import { copyFile, readFile, stat, rm, readdir } from 'node:fs/promises'
import path from 'node:path'
import { dialog, shell } from 'electron'
import {
  GUITAR_SPLIT_STEMS,
  LEGACY_STEM_ORDER,
  VOCAL_SEPARATION_PROFILES,
  normalizeSelectedStemForGuitarMode,
  stemStorageFormat,
  type ImportResult,
  type ImportStemsOptions,
  type ImportSourceOptions,
  type SeparationMode,
  type SongDetail,
  type SourceChoice
} from '@shared/domain.js'
import { parseLyrics } from '@shared/lyrics.js'
import { AUDIO_EXTENSIONS, SOURCE_AUDIO_EXTENSIONS, SOURCE_MEDIA_EXTENSIONS, VIDEO_EXTENSIONS, isVideoSource } from '@shared/media-formats.js'
import type { BandBuddyDatabase } from './database.js'
import type { Logger } from './logger.js'
import type { MediaService } from './media.js'
import type { AppPaths } from './paths.js'
import type { RuntimeManager } from './runtime.js'
export { AUDIO_EXTENSIONS, SOURCE_AUDIO_EXTENSIONS, SOURCE_MEDIA_EXTENSIONS, VIDEO_EXTENSIONS }
async function sha256(filePath: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', () => resolve(hash.digest('hex')))
  })
}

export class ImportService {
  constructor(
    private readonly paths: AppPaths,
    private readonly database: BandBuddyDatabase,
    private readonly media: MediaService,
    private readonly runtime: RuntimeManager,
    private readonly logger: Logger,
    private readonly changed: () => void,
    private readonly kickJobs: () => void
  ) {}

  async chooseSource(): Promise<SourceChoice | null> {
    const result = await dialog.showOpenDialog({
      title: '导入歌曲',
      properties: ['openFile'],
      filters: [
        { name: '音频与视频', extensions: [...SOURCE_MEDIA_EXTENSIONS].map((extension) => extension.slice(1)) },
        { name: '视频文件', extensions: [...VIDEO_EXTENSIONS].map((extension) => extension.slice(1)) },
        { name: '音频文件', extensions: [...SOURCE_AUDIO_EXTENSIONS].map((extension) => extension.slice(1)) }
      ]
    })
    const filePath = result.filePaths[0]
    if (result.canceled || !filePath) return null
    return { path: filePath, name: path.basename(filePath), inferredTitle: path.basename(filePath, path.extname(filePath)) }
  }

  async chooseStems(mode: 'files' | 'folder' = 'files'): Promise<SourceChoice[]> {
    const result = await dialog.showOpenDialog({
      title: mode === 'folder' ? '选择已分轨文件夹' : '选择已分轨音频',
      properties: mode === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'],
      filters: [{ name: '音频文件', extensions: [...AUDIO_EXTENSIONS].map((ext) => ext.slice(1)) }]
    })
    if (result.canceled) return []
    let files = result.filePaths
    if (mode === 'folder') {
      const folder = files[0]
      if (!folder) return []
      files = (await readdir(folder, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
        .map((entry) => path.join(folder, entry.name))
      const names = files.map(file => path.parse(file).name.toLowerCase())
      if (files.length === LEGACY_STEM_ORDER.length + 1 && names.includes('mixture') &&
          LEGACY_STEM_ORDER.every(stem => names.includes(stem))) {
        files = files.filter(file => path.parse(file).name.toLowerCase() !== 'mixture')
      }
      if (!files.length) throw new Error('文件夹中没有支持的音轨文件')
    }
    return files.map((file) => ({
      path: file, name: path.basename(file), inferredTitle: path.basename(file, path.extname(file))
    }))
  }

  async importStems(options: ImportStemsOptions): Promise<ImportResult> {
    if (!(await this.media.toolsReady())) throw new Error('FFMPEG_MISSING')
    for (const file of options.files) await this.validateAudioFile(file.path, AUDIO_EXTENSIONS)
    const probes = await Promise.all(options.files.map((file) => this.media.probe(file.path)))
    if (probes.some((probe) => !Number.isFinite(probe.durationMs) || probe.durationMs <= 0)) throw new Error('无效的音轨时长')
    const durationMs = Math.max(...probes.map((probe) => probe.durationMs))
    const difference = durationMs - Math.min(...probes.map((probe) => probe.durationMs))
    if (difference > 500 && !options.padMismatched) {
      return { ...this.emptyResult(), needsPadding: true, durationDifferenceMs: difference }
    }
    const settings = this.database.getSettings()
    return this.stageImport(settings.libraryRoot, async (songId, songRoot) => {
      const rawRoot = path.join(songRoot, 'source-stems')
      mkdirSync(rawRoot, { recursive: true })
      const files = []
      for (const file of options.files) {
        const destination = path.join(rawRoot, `${file.type}${path.extname(file.path).toLowerCase()}`)
        await copyFile(file.path, destination)
        files.push({ type: file.type, name: file.name.trim(), relPath: this.paths.toLibraryRelative(settings.libraryRoot, destination) })
      }
      const jobId = this.database.createSongWithJob({
        title: options.title?.trim() || path.basename(path.dirname(options.files[0]!.path)),
        artist: options.artist?.trim() || '', sourceRelPath: null, sourceHash: null,
        sourceFormat: 'existing-stems', durationMs, sampleRate: null, channels: null,
        artworkRelPath: null, status: 'queued', phase: '等待标准化分轨'
      }, songId, 'normalizeStems', {
        files, targetDurationMs: durationMs, padMismatched: Boolean(options.padMismatched)
      })
      return { songId, jobId, duplicate: null }
    })
  }

  async importLyrics(songId: string): Promise<SongDetail | null> {
    if (!this.database.getSongRow(songId)) throw new Error('SONG_NOT_FOUND')
    const result = await dialog.showOpenDialog({
      title: '导入歌词',
      buttonLabel: '导入歌词',
      properties: ['openFile'],
      filters: [{ name: '歌词与字幕', extensions: ['lrc', 'krc', 'qrc', 'srt', 'vtt', 'ttml'] }]
    })
    const filePath = result.filePaths[0]
    if (result.canceled || !filePath) return null
    if (!['.lrc', '.krc', '.qrc', '.srt', '.vtt', '.ttml'].includes(path.extname(filePath).toLowerCase())) throw new Error('UNSUPPORTED_LYRICS_FORMAT')
    const info = await stat(filePath)
    if (!info.isFile() || info.size === 0) throw new Error('LYRICS_FILE_EMPTY')
    const { decodeLyricFile, MAX_LYRICS_BYTES } = await import('./lyric-files.js')
    if (info.size > MAX_LYRICS_BYTES) throw new Error('LYRICS_FILE_TOO_LARGE')

    const content = decodeLyricFile(await readFile(filePath), path.extname(filePath).toLowerCase())
    if (!content.trim()) throw new Error('LYRICS_FILE_EMPTY')
    const fileName = path.basename(filePath)
    const lyrics = parseLyrics(content, fileName)
    if (lyrics.cues.length === 0) throw new Error('LRC_NO_TIMESTAMPS')

    const song = this.database.setLyrics(songId, fileName, content)
    this.logger.info('lyrics imported', { songId, fileName, cueCount: lyrics.cues.length })
    this.changed()
    return song
  }

  private canUseNative(mode: SeparationMode): boolean {
    const available = !!this.runtime.getInfo?.().nativeSix
    if (mode === 'onnx' && !available) throw new Error('当前应用未安装兼容六轨组件')
    return mode !== 'subroformer' && available
  }

  async importSource(options: ImportSourceOptions): Promise<ImportResult> {
    const mode = options.separationMode ?? 'auto'
    const native = this.canUseNative(mode)
    const selected = options.filePath ? { path: options.filePath } : await this.chooseSource()
    if (!selected) return this.emptyResult()
    const sourcePath = path.resolve(selected.path)
    await this.validateAudioFile(sourcePath, SOURCE_MEDIA_EXTENSIONS)
    const videoSource = isVideoSource(sourcePath)
    if (videoSource && !(await this.media.toolsReady())) throw new Error('FFMPEG_MISSING')
    // Validate streams before copying a potentially large video into the library.
    const sourceProbe = videoSource ? await this.media.probe(sourcePath) : null
    if (videoSource && !sourceProbe?.video) throw new Error('NO_VIDEO_STREAM')
    if (sourceProbe && sourceProbe.durationMs <= 0) throw new Error('INVALID_VIDEO_DURATION')
    const sourceHash = await sha256(sourcePath)
    const duplicate = this.database.findBySourceHash(sourceHash)
    if (duplicate && !options.forceDuplicate) {
      return { ...this.emptyResult(), duplicate }
    }

    const settings = this.database.getSettings()
    const selectedExtension = path.extname(sourcePath)
    const extension = selectedExtension.toLowerCase() === '.ncm' ? '.mp3' : selectedExtension.toLowerCase()
    const result = await this.stageImport(settings.libraryRoot, async (songId, songRoot) => {
      const sourceRoot = path.join(songRoot, 'source')
      mkdirSync(sourceRoot, { recursive: true })
      const copiedSource = path.join(sourceRoot, `original${extension}`)
      if (selectedExtension.toLowerCase() === '.ncm') {
        await this.media.convertNcmToMp3(
          sourcePath,
          path.join(sourceRoot, 'decoded.part'),
          path.join(sourceRoot, 'original.part.mp3'),
          copiedSource
        )
      } else {
        await copyFile(sourcePath, copiedSource)
        if (await sha256(copiedSource) !== sourceHash) throw new Error('SOURCE_COPY_HASH_MISMATCH')
      }
      const probe = sourceProbe ?? await this.media.probe(copiedSource)
      const artwork = path.join(songRoot, 'artwork', 'cover.jpg')
      const artworkRelPath = await this.media.extractArtwork(copiedSource, artwork)
        ? this.paths.toLibraryRelative(settings.libraryRoot, artwork) : null
      const runtimeReady = native || (await this.runtime.ensureDetected()).status === 'ready'
      // A second import of the same file may have committed while we copied or probed it.
      const concurrent = !options.forceDuplicate && this.database.findBySourceHash(sourceHash)
      if (concurrent) return { ...this.emptyResult(), duplicate: concurrent }
      const sourceRelPath = this.paths.toLibraryRelative(settings.libraryRoot, copiedSource)
      const jobId = this.database.createSongWithJob({
        title: options.title?.trim() || probe.title || path.basename(sourcePath, selectedExtension),
        artist: options.artist?.trim() || probe.artist || '',
        sourceRelPath,
        sourceHash,
        sourceFormat: probe.format ?? extension.slice(1),
        durationMs: probe.durationMs,
        sampleRate: probe.sampleRate,
        channels: probe.channels,
        artworkRelPath,
        status: runtimeReady ? 'queued' : 'blockedRuntime',
        phase: runtimeReady ? '等待分离' : '等待安装本地环境'
      }, songId, 'separate', {
        separationMode: mode,
        sourceRelPath,
        storageFormat: stemStorageFormat(settings.highQualityStems),
        guitarQuality: settings.guitarSeparationQuality,
        vocalModelId: VOCAL_SEPARATION_PROFILES[settings.vocalSeparationQuality].modelId,
        retry: 0
      })
      return { songId, jobId, duplicate: null }
    })
    if (result.songId) this.logger.info('source imported', { songId: result.songId, extension, sourceHash })
    return result
  }

  private async stageImport(
    libraryRoot: string,
    prepare: (songId: string, songRoot: string) => Promise<ImportResult>
  ): Promise<ImportResult> {
    const songId = randomUUID()
    const songRoot = this.paths.songDirectory(libraryRoot, songId)
    let result: ImportResult | undefined
    try {
      result = await prepare(songId, songRoot)
    } finally {
      if (!result?.songId) {
        await rm(songRoot, { recursive: true, force: true }).catch(error => this.logger.warn('import cleanup failed', error))
      }
    }
    if (!result.songId) return result
    this.changed()
    this.kickJobs()
    return result
  }

  async deleteSong(songId: string, cancelSongJobs: (songId: string) => Promise<void>): Promise<void> {
    const row = this.database.getSongRow(songId)
    if (!row) return
    await cancelSongJobs(songId)
    const settings = this.database.getSettings()
    const directory = this.paths.songDirectory(settings.libraryRoot, songId)
    if (existsSync(directory)) await shell.trashItem(directory)
    this.database.deleteSongRecord(songId)
    this.changed()
  }

  reSeparate(songId: string, mode: SeparationMode = 'auto'): string {
    const row = this.database.getSongRow(songId)
    if (!row) throw new Error('SONG_NOT_FOUND')
    if (!row.source_rel_path) throw new Error('ORIGINAL_SOURCE_NOT_AVAILABLE')
    const existing = this.database.activeSeparationJob(songId, 'separate')
    if (existing) {
      const current = this.database.getJob(existing)?.payload as { separationMode?: SeparationMode } | undefined
      if ((current?.separationMode ?? 'auto') !== mode) throw new Error('已有分轨任务，请在任务中心取消或等待完成后再切换模式')
      return existing
    }
    const settings = this.database.getSettings()
    const runtimeReady = this.canUseNative(mode) || this.runtime.getInfo().status === 'ready'
    const status = runtimeReady ? 'queued' : 'blockedRuntime'
    const phase = runtimeReady ? '等待重新分离' : '等待安装本地环境'
    const jobId = this.database.createJob('separate', songId, status, phase, {
      separationMode: mode,
      sourceRelPath: row.source_rel_path,
      storageFormat: stemStorageFormat(settings.highQualityStems),
      guitarQuality: settings.guitarSeparationQuality,
      vocalModelId: VOCAL_SEPARATION_PROFILES[settings.vocalSeparationQuality].modelId,
      retry: 0
    })
    this.database.setJobState(jobId, status, phase, 0)
    this.changed()
    this.kickJobs()
    return jobId
  }

  async refine(songId: string, group: 'vocals' | 'guitar', quality: 'fast' | 'high'): Promise<string> {
    const song = this.database.getSong(songId), row = this.database.getSongRow(songId)
    if (!song || !row?.source_rel_path || !row.active_separation_id) throw new Error('请使用保留原始音频的歌曲')
    const settings = this.database.getSettings()
    const file = this.database.getActiveStemFiles(songId).find(item => item.type === group)
    if (!file) throw new Error('找不到来源轨')
    const hash = group === 'vocals' ? await sha256(this.paths.resolveLibraryPath(settings.libraryRoot, file.relPath)) : ''
    const model = group === 'vocals' ? VOCAL_SEPARATION_PROFILES[quality].modelId : 'guitar-' + quality
    const storageFormat = stemStorageFormat(settings.highQualityStems)
    const jobId = this.database.sqlite.transaction(() => {
      const id = this.database.forkVersion(songId, row.active_separation_id!, group, model)
      if (group === 'vocals') return this.database.queueVocalSplit(songId, hash, VOCAL_SEPARATION_PROFILES[quality].modelId, storageFormat, false, id)!
      return this.database.createJob('guitarSplit', songId, 'queued', '等待生成吉他候选版本', {
        candidate: true, baseSeparationId: id, expectedActiveSeparationId: row.active_separation_id,
        guitarQuality: quality, sourceRelPath: row.source_rel_path, targetDurationMs: song.durationMs,
        baseEncodingGain: file.encodingGain ?? 1, storageFormat, retry: 0
      })
    })()
    this.changed()
    this.kickJobs()
    return jobId
  }

  async requestVocalSplit(songId: string): Promise<string | null> {
    const song = this.database.getSong(songId)
    if (!song) throw new Error('SONG_NOT_FOUND')
    const settings = this.database.getSettings()
    const file = this.database.getActiveStemFiles(songId).find(stem => stem.type === 'vocals')
    if (!file) throw new Error('VOCAL_SOURCE_NOT_AVAILABLE')
    const input = this.paths.resolveLibraryPath(settings.libraryRoot, file.relPath)
    if (!existsSync(input)) throw new Error('VOCAL_SOURCE_NOT_AVAILABLE')
    const hash = await sha256(input)
    // The input may have been replaced while hashing the file.
    if (this.database.getActiveStemFiles(songId).find(stem => stem.type === 'vocals')?.id !== file.id) throw new Error('STALE_VOCAL_SPLIT')
    const jobId = this.database.queueVocalSplit(songId, hash, VOCAL_SEPARATION_PROFILES[settings.vocalSeparationQuality].modelId, stemStorageFormat(settings.highQualityStems), true)
    this.changed()
    this.kickJobs()
    return jobId
  }

  requestGuitarSplit(songId: string): string | null {
    const song = this.database.getSong(songId)
    if (!song) throw new Error('SONG_NOT_FOUND')
    const splitTypes = new Set(song.stems.map((stem) => stem.type))
    if (GUITAR_SPLIT_STEMS.every((type) => splitTypes.has(type))) {
      this.database.savePractice({
        ...song.practice,
        guitarSplitEnabled: true,
        selectedStem: normalizeSelectedStemForGuitarMode(song.practice.selectedStem, true)
      })
      this.changed()
      return null
    }
    const row = this.database.getSongRow(songId)
    if (!row?.source_rel_path) throw new Error('ORIGINAL_SOURCE_NOT_AVAILABLE')
    if (row.active_separation_id && !splitTypes.has('guitar')) {
      throw new Error('此版本没有独立吉他轨，请先切换到六轨版本')
    }
    const settings = this.database.getSettings()
    const existing = this.database.activeSeparationJob(songId, row.active_separation_id ? 'guitarSplit' : 'separate')
    if (existing) {
      const payload = this.database.getJob(existing)?.payload
      this.database.updateJobPayload(existing, { ...(payload as object), enableGuitarSplitOnSuccess: true })
      return existing
    }
    if (!row.active_separation_id) {
      const runtimeReady = this.runtime.getInfo().status === 'ready'
      const status = runtimeReady ? 'queued' : 'blockedRuntime'
      const phase = runtimeReady ? '等待基础分轨' : '等待安装本地环境'
      const jobId = this.database.createJob('separate', songId, status, phase, {
        sourceRelPath: row.source_rel_path,
        storageFormat: stemStorageFormat(settings.highQualityStems),
        guitarQuality: settings.guitarSeparationQuality,
        vocalModelId: VOCAL_SEPARATION_PROFILES[settings.vocalSeparationQuality].modelId,
        enableGuitarSplitOnSuccess: true,
        retry: 0
      })
      this.database.setJobState(jobId, status, phase, 0)
      this.changed()
      this.kickJobs()
      return jobId
    }
    const runtimeReady = this.runtime.getInfo().status === 'ready'
    const status = runtimeReady ? 'queued' : 'blockedRuntime'
    const phase = runtimeReady ? '等待吉他细分' : '等待安装本地环境'
    const jobId = this.database.createJob('guitarSplit', songId, status, phase, {
      sourceRelPath: row.source_rel_path,
      storageFormat: stemStorageFormat(settings.highQualityStems),
      guitarQuality: settings.guitarSeparationQuality,
      vocalModelId: VOCAL_SEPARATION_PROFILES[settings.vocalSeparationQuality].modelId,
      baseSeparationId: row.active_separation_id,
      expectedActiveSeparationId: row.active_separation_id,
      baseEncodingGain: 1,
      targetDurationMs: song.durationMs,
      enableGuitarSplitOnSuccess: true,
      retry: 0
    })
    this.database.setJobState(jobId, status, phase, 0)
    this.changed()
    this.kickJobs()
    return jobId
  }

  openLocation(songId: string): void {
    const settings = this.database.getSettings()
    const directory = this.paths.songDirectory(settings.libraryRoot, songId)
    if (existsSync(directory)) shell.showItemInFolder(directory)
  }

  private async validateAudioFile(filePath: string, extensions: ReadonlySet<string>): Promise<void> {
    if (!extensions.has(path.extname(filePath).toLowerCase())) {
      throw new Error('UNSUPPORTED_MEDIA_FORMAT')
    }
    const info = await stat(filePath)
    if (!info.isFile() || info.size === 0) throw new Error('EMPTY_AUDIO_FILE')
  }

  private emptyResult(): ImportResult {
    return { songId: null, jobId: null, duplicate: null }
  }
}
