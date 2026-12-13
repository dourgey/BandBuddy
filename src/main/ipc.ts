import { resumeLabel } from '@shared/practice-training.js'
import { readStorageUsage } from './storage-usage.js'
import { REALTIME_CHANNEL } from '@shared/realtime-separation.js'
import type { RealtimeSeparationService } from './realtime-separation.js'
import { SCORES_CHANNEL, scoreCreateSchema, scoreSettingsSchema, scorePracticeSchema } from '@shared/scores.js'
import type { ScoreService } from './scores.js'
import { normalizeAppearance } from '@shared/appearance.js'
import { isDeepStrictEqual } from 'node:util'
import { appearanceSchema } from '@shared/appearance-schema.js'
import type { Appearance } from '@shared/appearance.js'
import type { LibraryUpdate } from '@shared/domain.js'
import { ARSENAL_CHANNEL, effectChainSchema, trackEffectsSchema } from '@shared/arsenal.js'
import type { ArsenalService } from './arsenal.js'
import type { AudioPluginService } from './audio-plugins.js'
import { PLUGINS_CHANNEL } from '@shared/audio-plugins.js'
import { NATIVE_AUDIO_CHANNEL } from '@shared/native-audio.js'
import type { NativeAudioService } from './native-audio.js'
import type { AiService } from './ai-service.js'
import { AI_CHANNEL } from '@shared/ai.js'
import { migrateDataRoots } from './data-migration.js'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { clipboard, dialog, ipcMain, shell } from 'electron'
import { diagnostics } from './diagnostics.js'
import path from 'node:path'
import { z } from 'zod'
import {
  IPC,
  appSettingsSchema,
  desktopLyricsPayloadSchema,
  exportRequestSchema,
  importSourceSchema,
  importStemsSchema,
  listSongsSchema,
  listSongsPageSchema,
  reconcileAudioSchema,
  practiceStateSchema,
  rehearsalDuplicateSchema,
  rehearsalRecordingStartSchema,
  rehearsalRecordingTrackUpdateSchema,
  rehearsalSaveSchema,
  recordingAudioSettingsSchema,
  recordingStartSchema,
  recordingTakeUpdateSchema,
  recordingTrackUpdateSchema,
  updateSongSchema,
  uuidSchema
} from '@shared/ipc.js'
import type { BandBuddyDatabase } from './database.js'
import type { ExportService } from './exporter.js'
import type { ImportService } from './imports.js'
import type { JobScheduler } from './jobs.js'
import type { RuntimeManager } from './runtime.js'
import type { EnvironmentManager } from './environment.js'
import { ENVIRONMENT_CHANNEL } from '@shared/environment.js'
import { SystemInformationService } from './system-information.js'
import type { MediaService } from './media.js'
import type { RecordingService } from './recording.js'
import type { DesktopLyricsWindow } from './desktop-lyrics.js'
import type { RehearsalService } from './rehearsals.js'
import type { RehearsalRecordingService } from './rehearsal-recording.js'
import type { LanService } from './lan.js'
import type { Logger } from './logger.js'

interface IpcServices {
  realtimeSeparation?: RealtimeSeparationService
  scores?: ScoreService
  ai?: AiService
  devicesChanged?: () => Promise<void>
  windowControlsRegistered?: boolean
  arsenal: ArsenalService
  audioPlugins?: AudioPluginService
  nativeAudio?: NativeAudioService
  getWindow: () => BrowserWindow | null
  database: BandBuddyDatabase
  lan: LanService
  imports: ImportService
  jobs: JobScheduler
  runtime: RuntimeManager
  environment?: EnvironmentManager
  media: MediaService
  exporter: ExportService
  recording: RecordingService
  rehearsals: RehearsalService
  rehearsalRecording: RehearsalRecordingService
  desktopLyrics: DesktopLyricsWindow
  logger: Logger
  isTrustedUrl: (url: string) => boolean
  emitAppearance: (appearance: Appearance) => void
  emitLibraryUpdate: (update: LibraryUpdate) => void
  emitSettings: () => void
  emitLibrary: () => void
  emitTasks: () => void
}

export function registerIpc(services: IpcServices): void {
  const requireAudioAvailable = (): void => {
    if (services.realtimeSeparation?.active) throw new Error('请先停止实时分轨测试或播放')
  }
  const realtimeCommand = z.object({ op: z.enum(['capabilities', 'state', 'configure', 'importSprime', 'monitor', 'test', 'start', 'stop', 'mix', 'openSetup']), input: z.unknown().optional() })
  ipcMain.handle(REALTIME_CHANNEL, async (event, input: unknown) => {
    assertTrustedSender(event, services.getWindow(), services.isTrustedUrl)
    const value = realtimeCommand.parse(input)
    const service = services.realtimeSeparation
    if (!service) throw new Error('实时分轨服务不可用')
    switch (value.op) {
      case 'capabilities': return service.capabilities()
      case 'state': return service.state()
      case 'configure': return service.configure(value.input)
      case 'importSprime': {
        const result = await dialog.showOpenDialog({ title: '导入 SubRoFormer S′ v2 权重', properties: ['openFile'],
          filters: [{ name: 'S′ v2 FP16', extensions: ['gguf'] }] })
        if (result.canceled || !result.filePaths[0]) return false
        if (migrating) throw new Error('数据目录正在迁移，请稍后重试')
        activeMutations++
        try { return await service.importSprime(result.filePaths[0]) }
        finally { activeMutations-- }
      }
      case 'monitor': return service.monitor()
      case 'test': return service.begin(true)
      case 'start': return service.begin(false)
      case 'stop': return service.stop()
      case 'mix': return service.mix(value.input)
      case 'openSetup': return service.openSetup(z.enum(['routing', 'driver', 'permission', 'macDriver']).parse(value.input))
    }
  })
  // Chat content and credentials never enter the generic IPC diagnostics logger.
  ipcMain.handle(AI_CHANNEL, async (event, input: unknown) => {
    assertTrustedSender(event, services.getWindow(), services.isTrustedUrl)
    const value = z.object({ op: z.enum(['settings', 'saveSettings', 'testSettings', 'list', 'get', 'create', 'rename', 'delete', 'send', 'retry', 'cancel']), id: z.string().uuid().optional(), title: z.string().trim().min(1).max(100).optional(), input: z.unknown().optional() }).parse(input)
    const ai = services.ai
    if (!ai) throw new Error('AI 服务不可用，请重新打开应用。')
    switch (value.op) {
      case 'settings': return ai.getSettings()
      case 'saveSettings': return ai.saveSettings(value.input)
      case 'testSettings': return ai.testSettings(value.input)
      case 'list': return ai.list()
      case 'get': return ai.get(uuidSchema.parse(value.id))
      case 'create': return ai.create()
      case 'rename': return ai.rename(uuidSchema.parse(value.id), z.string().trim().min(1).max(100).parse(value.title))
      case 'delete': return ai.delete(uuidSchema.parse(value.id))
      case 'send': return ai.send(value.input)
      case 'retry': return ai.retry(uuidSchema.parse(value.id))
      case 'cancel': return ai.cancel(uuidSchema.parse(value.id))
    }
  })
  const systemInformation = new SystemInformationService({
    settings: () => services.database.getSettings(),
    environment: () => services.environment!.get(),
    runtime: () => services.runtime.getInfo(),
    media: () => services.media.capabilities(),
    diagnostics: () => services.environment!.diagnosticReport(),
    devices: () => services.recording.devices()
  })
  let rehearsalRecovery: Promise<void> | undefined
  const recoverRehearsal = (): Promise<void> => rehearsalRecovery ??= services.rehearsalRecording.recoverInterruptedSessions()
  let migrating = false
  let activeMutations = 0
  const storageMutations = new Set<string>([
    IPC.libraryImportStems, IPC.libraryImportSource, IPC.libraryDelete, IPC.libraryReseparate, IPC.librarySelectVersion, IPC.libraryRefine, IPC.settingsClearCache,
    IPC.libraryRequestGuitarSplit, IPC.libraryRequestVocalSplit, IPC.libraryImportLyrics, IPC.exportStart,
    IPC.recordingStart, IPC.rehearsalRecordingStart, IPC.runtimeInstall, IPC.runtimeRepair,
    IPC.runtimeRemove, IPC.runtimeClearModel, IPC.settingsUpdate, IPC.tasksRetry,
    IPC.recordingUpdateTake, IPC.recordingDeleteTrack, IPC.recordingDeleteTake, IPC.recordingCreateTrack, IPC.recordingUpdateTrack,
    IPC.rehearsalCreate, IPC.rehearsalSave, IPC.rehearsalDuplicate, IPC.rehearsalDelete,
    IPC.rehearsalRecordingCreateTrack, IPC.rehearsalRecordingUpdateTrack,
    IPC.rehearsalRecordingUpdateTake, IPC.rehearsalRecordingDeleteTake, ARSENAL_CHANNEL, `${ARSENAL_CHANNEL}:pcm`
  ])
  const handle = <T>(channel: string, callback: (event: IpcMainInvokeEvent, input: T) => unknown | Promise<unknown>): void => {
    ipcMain.handle(channel, async (event, input: T) => {
      assertTrustedSender(event, services.getWindow(), services.isTrustedUrl)
      if (migrating && storageMutations.has(channel)) throw new Error('数据目录正在迁移，请完成后重试。')
      if (storageMutations.has(channel)) activeMutations++
      const startedAt = Date.now()
      services.logger.capture('debug', 'ipc invoke started', { channel })
      try {
        const result = await callback(event, input)
        services.logger.capture('debug', 'ipc invoke completed', { channel, durationMs: Date.now() - startedAt })
        return result
      } catch (error) {
        services.logger.capture('error', 'ipc invoke failed', { channel, durationMs: Date.now() - startedAt, error })
        if (/recording|arsenal/i.test(channel) && /AUDIO|DEVICE|MICROPHONE|SAMPLE_RATE|INPUT_CHANNEL|PORTAUDIO|RTAUDIO/i.test(String(error))) services.environment?.reportAudioFailure(error)
        else if (channel !== `${ARSENAL_CHANNEL}:pcm`) diagnostics.record({ component: 'task', stage: channel, result: 'failed', details: error })
        throw error
      } finally {
        if (storageMutations.has(channel)) activeMutations--
      }
    })
  }

  // Model credentials never enter generic IPC diagnostics. Mutations still participate in storage migration locking.
  ipcMain.handle(SCORES_CHANNEL, async (event, input: unknown) => {
    assertTrustedSender(event, services.getWindow(), services.isTrustedUrl)
    const value = z.object({ op: z.enum(['list', 'get', 'create', 'transcribe', 'render', 'practice', 'notation', 'export', 'delete', 'runtime', 'prepare', 'cancelPreparation', 'soundfont']), id: uuidSchema.optional(), input: z.unknown().optional() }).parse(input)
    const service = services.scores
    if (!service) throw new Error('藏经阁服务尚未就绪')
    if (migrating) throw new Error('数据目录正在迁移，请稍后重试')
    activeMutations++
    try {
      const id = (): string => uuidSchema.parse(value.id)
      switch (value.op) {
        case 'list': return await service.list()
        case 'get': return await service.get(id(), true)
        case 'create': return await service.create(scoreCreateSchema.parse(value.input))
        case 'transcribe': {
          const options = z.object({ model: z.enum(['small', 'medium', 'large']), device: z.enum(['auto', 'cpu', 'cuda', 'mps']).default('auto') }).parse(value.input)
          return await service.transcribe(id(), options.model, options.device)
        }
        case 'render': return await service.render(id(), scoreSettingsSchema.parse(value.input))
        case 'practice': return await service.savePractice(id(), scorePracticeSchema.parse(value.input))
        case 'notation': {
          const options = z.object({ trackIds: z.array(z.string().regex(/^[\w-]+$/)).max(128), tab: z.boolean(), startBar: z.number().int().min(0).max(12000) }).parse(value.input)
          return await service.notation(id(), options.trackIds, options.tab, options.startBar)
        }
        case 'export': {
          const options = z.object({ trackIds: z.array(z.string().regex(/^[\w-]+$/)).max(128), format: z.enum(['midi', 'musicxml']), quantized: z.boolean(), tab: z.boolean() }).parse(value.input)
          return await service.export(id(), options.trackIds, options.format, options.quantized, options.tab)
        }
        case 'delete': return await service.delete(id())
        case 'runtime': return await service.runtime.get()
        case 'prepare': return await service.runtime.prepare(z.object({ acceptLicense: z.boolean(), token: z.string().max(500).optional(), model: z.enum(['small', 'medium', 'large']), importLocal: z.boolean().optional() }).parse(value.input))
        case 'cancelPreparation': return await service.runtime.cancel()
        case 'soundfont': return await service.soundfont()
      }
    } finally { activeMutations-- }
  })

  // High-rate PCM uses a dedicated trusted channel; never put audio packets in diagnostics.
  ipcMain.handle(`${ARSENAL_CHANNEL}:output`, (event, bus) => {
    assertTrustedSender(event, services.getWindow(), services.isTrustedUrl)
    return services.arsenal.outputTransport.open(z.number().int().min(0).max(7).parse(bus))
  })
  ipcMain.handle(`${ARSENAL_CHANNEL}:pcm`, async (event,input) => {
    assertTrustedSender(event,services.getWindow(),services.isTrustedUrl)
    return services.arsenal.feed(z.object({bus:z.number().int().min(0).max(7),sampleRate:z.number().min(8000).max(192000),samples:z.array(z.number().finite()).max(16384),reset:z.boolean().optional()}).parse(input))
  })
  handle(NATIVE_AUDIO_CHANNEL, async (_event, input) => {
    const service = services.nativeAudio; if (!service) throw new Error('NATIVE_AUDIO_UNAVAILABLE')
    const value = z.object({ op: z.enum(['enabled', 'load', 'refresh', 'update', 'play', 'pause', 'seek', 'unload']), songId: uuidSchema.optional(), practice: practiceStateSchema.optional(), countInBeats: z.union([z.literal(0), z.literal(4), z.literal(8)]).optional(), positionMs: z.number().finite().nonnegative().optional() }).parse(input)
    if (value.op === 'play') requireAudioAvailable()
    if (value.op === 'enabled') return service.enabled()
    if (value.op === 'load') return service.load(uuidSchema.parse(value.songId), practiceStateSchema.parse(value.practice))
    if (value.op === 'refresh') return service.refresh(uuidSchema.parse(value.songId))
    if (value.op === 'update') return service.update(practiceStateSchema.parse(value.practice))
    return service.command(value.op, { ...(value.countInBeats !== undefined ? { countInBeats: value.countInBeats } : {}), ...(value.positionMs !== undefined ? { positionMs: value.positionMs } : {}) })
  })
  handle(PLUGINS_CHANNEL, async (_event, input) => {
    const service = services.audioPlugins
    if (!service) throw new Error('PLUGIN_HOST_UNAVAILABLE')
    const value = z.object({ op: z.enum(['list', 'scan', 'addDirectory', 'editor', 'parameters', 'parameter', 'save', 'status']), instanceId: z.string().uuid().optional(), open: z.boolean().optional(), retryFailed: z.boolean().optional(), parameterId: z.number().int().nonnegative().optional(), value: z.number().finite().min(0).max(1).optional() }).parse(input)
    switch (value.op) {
      case 'list': return service.list()
      case 'scan': return service.scan(value.retryFailed)
      case 'status': return service.status()
      case 'addDirectory': {
        const result = await dialog.showOpenDialog({ title: '添加本机插件目录', properties: ['openDirectory'] })
        return result.canceled || !result.filePaths[0] ? service.list() : service.addDirectory(result.filePaths[0])
      }
      case 'editor': return service.editor(uuidSchema.parse(value.instanceId), value.open ?? true)
      case 'parameters': return service.parameters(uuidSchema.parse(value.instanceId))
      case 'parameter': return service.parameter(uuidSchema.parse(value.instanceId), z.number().int().nonnegative().parse(value.parameterId), z.number().min(0).max(1).parse(value.value))
      case 'save': return service.save(uuidSchema.parse(value.instanceId))
    }
  })
  handle(ARSENAL_CHANNEL, async (_event, input) => {
    const i = z.object({op:z.string()}).passthrough().parse(input)
    const arsenal=services.arsenal
    switch(i.op) {
      case 'list': return arsenal.list()
      case 'state': return arsenal.monitorState()
      case 'command': return arsenal.command(i.input as import('@shared/arsenal.js').ArsenalCommand)
      case 'import': return arsenal.importAsset(z.enum(['nam','ir']).parse(i.kind),z.number().min(8000).max(192000).optional().parse(i.sampleRate))
      case 'save': return arsenal.savePreset(z.object({id:z.string().uuid().optional(),name:z.string().trim().min(1).max(100),chain:effectChainSchema,tags:z.array(z.string().max(30)).max(20).optional(),favorite:z.boolean().optional()}).parse(i))
      case 'delete': return arsenal.deletePreset(uuidSchema.parse(i.id))
      case 'deleteAsset': return arsenal.deleteAsset(z.string().regex(/^[a-f0-9]{64}$/).parse(i.id))
      case 'prepare': return arsenal.prepare(effectChainSchema.parse(i.chain))
      case 'track': return arsenal.setTrack(uuidSchema.parse(i.trackId),trackEffectsSchema.parse(i.effects))
      case 'monitor': {
        if (i.mode !== 'off') requireAudioAvailable()
        return arsenal.monitor(z.enum(['off','dry','wet']).parse(i.mode),effectChainSchema.parse(i.chain),z.string().uuid().optional().parse(i.trackId))
      }
      default: throw new Error('UNKNOWN_ARSENAL_OPERATION')
    }
  })

  handle(IPC.libraryList, (_event, input) => {
    const parsed = listSongsSchema.parse(input ?? {})
    return services.database.listSongs(parsed.query, parsed.filter)
  })
  handle(IPC.libraryListPage, (_event, input) => services.database.listSongsPage(listSongsPageSchema.parse(input ?? {})))
  handle(IPC.appearanceGet, () => services.database.getSettings().appearance)
  handle(IPC.appearanceSet, (_event, input) => {
    const appearance = appearanceSchema.parse(input)
    const settings = services.database.getSettings()
    services.database.saveSettings({ ...settings, appearance })
    services.emitAppearance(appearance)
    services.emitSettings()
    return appearance
  })
  handle(IPC.settingsReconcileAudio, (_event, input) => {
    if (services.recording.isActive() || services.rehearsalRecording.isActive()) throw new Error('录音正在进行，请先停止录音再调整音频设备。')
    const request = reconcileAudioSchema.parse(input)
    const settings = services.database.getSettings()
    const currentAudio = { audioOutputDeviceId: settings.audioOutputDeviceId, recordingAudio: settings.recordingAudio }
    if (!isDeepStrictEqual(currentAudio, request.expected)) return settings
    const saved = services.database.saveSettings({ ...settings, audioOutputDeviceId: request.audioOutputDeviceId, recordingAudio: request.recordingAudio })
    services.emitSettings()
    return saved
  })
  handle(IPC.libraryGet, async (_event, input) => {
    const id = uuidSchema.parse(input)
    await services.recording.recoverSong(id)
    services.recording.scheduleRecovery?.(() => !migrating && !activeMutations && !services.realtimeSeparation?.active
      && !services.rehearsalRecording.isActive() && !services.database.hasActiveJobs())
    requireAudioAvailable()
    return services.database.getSong(id)
  })
  handle(IPC.lanStatus, () => services.lan.status())
  handle(IPC.lanSetEnabled, (_event, input) => services.lan.setEnabled(z.boolean().parse(input)))
  handle(IPC.libraryChooseStems, (_event, input) => services.imports.chooseStems(z.enum(['files', 'folder']).default('files').parse(input)))
  handle(IPC.libraryImportStems, (_event, input) => services.imports.importStems(importStemsSchema.parse(input)))
  handle(IPC.libraryChooseSource, () => services.imports.chooseSource())
  handle(IPC.libraryImportSource, (_event, input) => services.imports.importSource(importSourceSchema.parse(input)))
  handle(IPC.libraryImportLyrics, (_event, input) => services.imports.importLyrics(uuidSchema.parse(input)))
  handle(IPC.libraryUpdate, (_event, input) => {
    const parsed = updateSongSchema.parse(input)
    const result = services.database.updateSong(parsed.id, parsed.patch)
    services.emitLibrary()
    return result
  })
  handle(IPC.libraryDelete, async (_event, input) => {
    const songId = uuidSchema.parse(input)
    if (services.recording.isActive() && services.recording.getState().songId === songId) throw new Error('RECORDING_SESSION_BUSY')
    await services.imports.deleteSong(songId, (id) => services.jobs.cancelSongJobs(id))
  })
  handle(IPC.libraryOpenLocation, (_event, input) => services.imports.openLocation(uuidSchema.parse(input)))
  handle(IPC.libraryVersions, (_event, input) => services.database.separationVersions(uuidSchema.parse(input)))
  handle(IPC.librarySelectVersion, (_event, input) => {
    requireAudioAvailable()
    if (services.recording.isActive() || services.rehearsalRecording.isActive()) throw new Error('请先停止录音')
    const { songId, version } = z.object({ songId: uuidSchema, version: uuidSchema }).parse(input)
    services.database.selectVersion(songId, version)
    services.emitLibrary()
  })
  handle(IPC.libraryRefine, (_event, input) => {
    const { songId, group, quality } = z.object({
      songId: uuidSchema, group: z.enum(['vocals', 'guitar']), quality: z.enum(['fast', 'high'])
    }).parse(input)
    return services.imports.refine(songId, group, quality)
  })
  handle(IPC.libraryReseparate, (_event, input) => services.imports.reSeparate(uuidSchema.parse(input)))
  handle(IPC.libraryRequestGuitarSplit, (_event, input) => services.imports.requestGuitarSplit(uuidSchema.parse(input)))
  handle(IPC.libraryRequestVocalSplit, (_event, input) => services.imports.requestVocalSplit(uuidSchema.parse(input)))
  handle(IPC.practiceSave, async (_event, input) => {
    const practice = practiceStateSchema.parse(input)
    services.database.savePractice(practice)
    await services.arsenal.refreshMonitorMix(practice)
    const song = services.database.getSongSummary(practice.songId)
    if (song) song.resumeLabel = resumeLabel(practice)
    if (song) services.emitLibraryUpdate({ songId: practice.songId, song, kind: 'updated' })
  })

  handle(IPC.tasksList, () => services.database.listJobs())
  handle(IPC.tasksCancel, async (_event, input) => services.jobs.cancel(uuidSchema.parse(input)))
  handle(IPC.tasksRetry, (_event, input) => {
    const parsed = z.object({ jobId: uuidSchema, useCpu: z.boolean().default(false) }).parse(input)
    services.jobs.retry(parsed.jobId, parsed.useCpu)
  })
  handle(IPC.tasksClear, () => {
    services.database.clearFinishedJobs()
    services.emitTasks()
  })

  handle(IPC.runtimeGet, () => services.runtime.getInfo())
  handle(IPC.runtimeDetect, async () => { if (services.environment) { await services.environment.check(); return services.runtime.getInfo() }; return services.runtime.detect() })
  handle(IPC.runtimeInstall, async () => { if (services.environment) { await services.environment.resume(); return services.runtime.getInfo() }; return services.runtime.install() })
  handle(IPC.runtimeCancel, async () => { if (services.environment) await services.environment.pause(); else services.runtime.cancelInstall() })
  handle(IPC.runtimeRepair, async () => { if (services.environment) { await services.environment.repair(); return services.runtime.getInfo() }; return services.runtime.repair() })
  handle(IPC.runtimeRemove, async (_event, input) => { requireAudioAvailable(); const includeModels = z.boolean().default(false).parse(input); await services.environment?.pause(); return services.runtime.removeEnvironment(includeModels) })
  handle(IPC.runtimeClearModel, async () => { requireAudioAvailable(); await services.environment?.pause(); return services.runtime.clearModelCache() })

  handle(ENVIRONMENT_CHANNEL, async (_event, input) => {
    const request = z.object({ op: z.enum(['get', 'check', 'prepare', 'pause', 'resume', 'repair', 'export', 'diagnostics', 'copy', 'systemInformation', 'copySystemInformation', 'action', 'networkRestored', 'devicesChanged']), reportId: z.string().uuid().optional(), diagnosticId: z.string().uuid().optional(), scope: z.object({ diagnosticId: z.string().uuid().optional(), jobId: z.string().max(100).optional() }).optional(), action: z.enum(['retry', 'repair', 'storage', 'network', 'audio', 'microphone', 'driver', 'time', 'security', 'restart', 'repairApplication']).optional() }).parse(input)
    const environment = services.environment!
    if (!environment) throw new Error('ENVIRONMENT_SERVICE_UNAVAILABLE')
    if (migrating && !['get', 'pause', 'export', 'diagnostics', 'copy', 'systemInformation', 'copySystemInformation'].includes(request.op)) throw new Error('数据目录正在迁移，请完成后重试。')
    if (request.op === 'systemInformation') return systemInformation.collect()
    if (request.op === 'copySystemInformation') { clipboard.writeText(systemInformation.text(z.string().uuid().parse(request.reportId))); return }
    if (request.op === 'get') return environment.get()
    if (request.op === 'check') return environment.check(request.diagnosticId)
    if (request.op === 'prepare') { await environment.startAutomatically(); return environment.get() }
    if (request.op === 'pause') return environment.pause()
    if (request.op === 'resume') return environment.resume()
    if (request.op === 'repair') return environment.repair(request.diagnosticId)
    if (request.op === 'diagnostics') return environment.diagnosticReport(request.scope)
    if (request.op === 'copy') { clipboard.writeText(environment.diagnosticReport(request.scope).summary); return }
    if (request.op === 'networkRestored') return environment.networkRestored()
    if (request.op === 'devicesChanged') return services.devicesChanged?.()
    if (request.op === 'export') {
      const selected = await dialog.showSaveDialog({ title: '导出诊断信息', defaultPath: 'BandBuddy-diagnostics.json', filters: [{ name: '诊断信息', extensions: ['json'] }] })
      if (selected.canceled || !selected.filePath) return null
      await environment.exportDiagnostics(selected.filePath, request.scope); return selected.filePath
    }
    if (request.action === 'retry' || request.action === 'repair') { await environment.repair(request.diagnosticId); return }
    const mac = process.platform === 'darwin'
    const issue = environment.get().issues.find(item => item.diagnosticId === request.diagnosticId)
    const gpu = services.runtime.getInfo().gpu
    const driver = mac ? 'x-apple.systempreferences:com.apple.Software-Update-Settings.extension' : issue?.capability !== 'recording' && /nvidia/i.test(`${gpu?.name ?? ''} ${JSON.stringify(issue?.evidence ?? {})}`) ? 'https://www.nvidia.com/en-us/drivers/' : 'ms-settings:windowsupdate'
    const links = {
      network: mac ? 'x-apple.systempreferences:com.apple.Network-Settings.extension' : 'ms-settings:network-status',
      microphone: mac ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone' : 'ms-settings:privacy-microphone',
      audio: mac ? 'x-apple.systempreferences:com.apple.Sound-Settings.extension' : 'ms-settings:sound',
      driver,
      time: mac ? 'x-apple.systempreferences:com.apple.preference.datetime' : 'ms-settings:dateandtime',
      security: mac ? 'x-apple.systempreferences:com.apple.preference.security' : 'windowsdefender:',
      storage: mac ? 'x-apple.systempreferences:com.apple.settings.Storage' : 'ms-settings:storagesense',
      repairApplication: 'https://github.com/dourgey/BandBuddy/releases'
    }
    if (request.action && request.action in links) await shell.openExternal(links[request.action as keyof typeof links])
  })

  handle(IPC.settingsGet, () => services.database.getSettings())
  handle(IPC.settingsCacheUsage, () => services.nativeAudio?.cacheUsage() ?? 0)
  handle(IPC.settingsClearCache, () => {
    if (!services.nativeAudio) throw new Error('当前环境无法访问原生播放缓存')
    return services.nativeAudio.clearCache()
  })
  handle(IPC.settingsStorageUsage, () => readStorageUsage(services.database.getSettings()))
  handle(IPC.settingsChooseDataRoot, async (_event, input) => {
    const currentLibraryRoot = z.string().max(1000).optional().parse(input)
    const defaultPath = currentLibraryRoot && path.basename(currentLibraryRoot).toLowerCase() === 'music'
      ? path.dirname(currentLibraryRoot)
      : currentLibraryRoot
    const selected = await dialog.showOpenDialog({
      title: '选择 BandBuddy 数据目录',
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    if (selected.canceled || !selected.filePaths[0]) return null
    const dataRoot = path.resolve(selected.filePaths[0])
    const runtimeRoot = path.join(dataRoot, 'envs')
    return {
      dataRoot,
      libraryRoot: path.join(dataRoot, 'music'),
      runtimeRoot,
      modelRoot: path.join(runtimeRoot, 'models')
    }
  })
  handle(IPC.settingsSetDebugMode, (_event, input) => {
    const enabled = z.boolean().parse(input)
    const saved = services.database.saveSettings({ ...services.database.getSettings(), debugMode: enabled })
    services.logger.setDebugMode(enabled)
    services.emitSettings()
    return saved
  })
  handle(IPC.settingsRevealDebugLog, async () => {
    await services.logger.flush()
    shell.showItemInFolder(services.logger.ensureDebugLog())
  })
  handle(IPC.settingsUpdate, async (_event, input) => {
    const settings = appSettingsSchema.parse(input)
    const previous = services.database.getSettings()
    const rootsChanged = ['libraryRoot', 'runtimeRoot', 'modelRoot'].some(key => previous[key as keyof typeof previous] !== settings[key as keyof typeof settings])
    if (rootsChanged && (activeMutations > 1 || services.database.hasActiveJobs() || services.recording.isActive()
      || services.rehearsalRecording.isActive() || services.runtime.isInstalling() || services.environment?.isBusy() || services.scores?.runtime.get().busy)) {
      throw new Error('请先完成或取消正在进行的导入、分轨、导出和录音，再更换数据目录。')
    }
    if (rootsChanged) migrating = true
    let saved = previous
    try {
      await migrateDataRoots(previous, settings, () => {
        // Narrow appearance/audio updates may complete while a large copy is running.
        const latest = services.database.getSettings()
        saved = services.database.saveSettings({ ...settings,
          appearance: isDeepStrictEqual(previous.appearance, settings.appearance) ? latest.appearance : settings.appearance,
          audioOutputDeviceId: previous.audioOutputDeviceId === settings.audioOutputDeviceId ? latest.audioOutputDeviceId : settings.audioOutputDeviceId,
          recordingAudio: isDeepStrictEqual(previous.recordingAudio, settings.recordingAudio) ? latest.recordingAudio : settings.recordingAudio
        })
      })
    } finally { if (rootsChanged) migrating = false }
    if (!isDeepStrictEqual(previous.appearance, saved.appearance)) services.emitAppearance(saved.appearance)
    services.desktopLyrics.setStyle(saved.desktopLyricsTextColor, saved.desktopLyricsBackgroundColor, saved.desktopLyricsBold)
    services.desktopLyrics.setFontSize(saved.desktopLyricsFontSize)
    services.desktopLyrics.setBackgroundTransparency(saved.desktopLyricsBackgroundTransparency)
    services.logger.setDebugMode(saved.debugMode)
    services.emitSettings()
    if (!isDeepStrictEqual(previous.network, saved.network) || previous.preferredDevice !== saved.preferredDevice
      || previous.runtimeRoot !== saved.runtimeRoot || previous.modelRoot !== saved.modelRoot) {
      if (services.environment) void services.environment.configurationChanged(rootsChanged).catch(error => services.logger.warn('environment recheck deferred', error))
      else void services.runtime.detect()
    }
    return saved
  })

  handle(IPC.mediaCapabilities, () => services.media.capabilities())
  handle(IPC.mediaPrepareOutputDevice, (_event, input) =>
    services.recording.prepareOutputDevice(z.string().min(1).max(500).nullable().parse(input)))
  handle(IPC.mediaDetectBpm, (_event, input) => { requireAudioAvailable(); return services.media.detectBpm(uuidSchema.parse(input)) })
  handle(IPC.mediaDetectKey, async (_event, input) => {
    const result = await services.media.detectKey(uuidSchema.parse(input))
    services.emitLibrary()
    return result
  })

  handle(IPC.exportChoosePath, async (_event, input) => {
    const parsed = z.object({
      kind: z.enum(['stems', 'mix']),
      format: z.enum(['wav', 'flac', 'mp3']),
      songTitle: z.string().min(1).max(200)
    }).parse(input)
    return await services.exporter.choosePath(parsed.kind, parsed.format, parsed.songTitle)
  })
  handle(IPC.exportStart, (_event, input) => services.exporter.start(exportRequestSchema.parse(input)))

  handle(IPC.recordingGetState, () => services.recording.getState())
  handle(IPC.recordingDevices, () => services.recording.devices())
  handle(IPC.recordingStartTest, () => { requireAudioAvailable(); return services.recording.startTest() })
  handle(IPC.recordingStopTest, () => services.recording.stopTest())
  handle(IPC.recordingStart, async (_event, input) => {
    requireAudioAvailable()
    const request = recordingStartSchema.parse(input)
    await services.recording.recoverSong(request.songId)
    if (services.rehearsalRecording.isActive()) throw new Error('RECORDING_SESSION_BUSY')
    return services.recording.start(request)
  })
  handle(IPC.recordingStop, () => services.recording.stop())
  handle(IPC.recordingCancel, () => services.recording.cancel())
  handle(IPC.recordingUpdateTake, (_event, input) => services.recording.updateTake(recordingTakeUpdateSchema.parse(input)))
  handle(IPC.recordingDeleteTrack, (_event, input) => services.recording.deleteTrack(uuidSchema.parse(input)))
  handle(IPC.recordingDeleteTake, (_event, input) => services.recording.deleteTake(uuidSchema.parse(input)))
  handle(IPC.recordingSelectTake, (_event, input) => {
    const parsed = z.object({ recordingTrackId: uuidSchema, takeId: uuidSchema.nullable() }).parse(input)
    services.recording.selectTake(parsed.recordingTrackId, parsed.takeId)
  })
  handle(IPC.recordingCreateTrack, (_event, input) => services.recording.createTrack(uuidSchema.parse(input)))
  handle(IPC.recordingUpdateTrack, (_event, input) => {
    const parsed = recordingTrackUpdateSchema.parse(input)
    return services.recording.updateTrack(parsed.recordingTrackId, parsed.patch)
  })

  handle(IPC.rehearsalList, () => services.rehearsals.list())
  handle(IPC.rehearsalGet, async (_event, input) => {
    const id = uuidSchema.parse(input)
    await recoverRehearsal()
    requireAudioAvailable()
    return services.rehearsals.get(id)
  })
  handle(IPC.rehearsalCreate, (_event, input) => {
    const name = z.string().trim().min(1).max(100).optional().parse(input)
    return services.rehearsals.create(name)
  })
  handle(IPC.rehearsalSave, (_event, input) => services.rehearsals.save(rehearsalSaveSchema.parse(input)))
  handle(IPC.rehearsalDuplicate, (_event, input) => {
    const parsed = rehearsalDuplicateSchema.parse(input)
    return services.rehearsals.duplicate(parsed.rehearsalId, parsed.revisionId)
  })
  handle(IPC.rehearsalDelete, async (_event, input) => {
    const rehearsalId = uuidSchema.parse(input)
    if (services.rehearsalRecording.isActive() && services.rehearsalRecording.getState().rehearsalId === rehearsalId) {
      throw new Error('RECORDING_SESSION_BUSY')
    }
    await services.rehearsals.delete(rehearsalId)
  })
  handle(IPC.rehearsalRecordingCreateTrack, (_event, input) => {
    return services.rehearsalRecording.createTrack(uuidSchema.parse(input))
  })
  handle(IPC.rehearsalRecordingUpdateTrack, (_event, input) => {
    const parsed = rehearsalRecordingTrackUpdateSchema.parse(input)
    return services.rehearsalRecording.updateTrack(parsed.recordingTrackId, parsed.patch)
  })
  handle(IPC.rehearsalRecordingSelectTake, (_event, input) => {
    const parsed = z.object({ recordingTrackId: uuidSchema, takeId: uuidSchema.nullable() }).parse(input)
    services.rehearsalRecording.selectTake(parsed.recordingTrackId, parsed.takeId)
  })
  handle(IPC.rehearsalRecordingUpdateTake, (_event, input) => {
    return services.rehearsalRecording.updateTake(recordingTakeUpdateSchema.parse(input))
  })
  handle(IPC.rehearsalRecordingDeleteTake, (_event, input) => {
    return services.rehearsalRecording.deleteTake(uuidSchema.parse(input))
  })
  handle(IPC.rehearsalRecordingGetState, () => services.rehearsalRecording.getState())
  handle(IPC.rehearsalRecordingStart, async (_event, input) => {
    requireAudioAvailable()
    await recoverRehearsal()
    return services.rehearsalRecording.start(rehearsalRecordingStartSchema.parse(input))
  })
  handle(IPC.rehearsalRecordingPause, () => services.rehearsalRecording.pause())
  handle(IPC.rehearsalRecordingResume, () => services.rehearsalRecording.resume())
  handle(IPC.rehearsalRecordingStop, () => services.rehearsalRecording.stop())
  handle(IPC.rehearsalRecordingCancel, () => services.rehearsalRecording.cancel())

  handle(IPC.desktopLyricsSetVisible, (_event, input) => {
    const visible = z.boolean().parse(input)
    const settings = services.database.getSettings()
    services.desktopLyrics.setStyle(settings.desktopLyricsTextColor, settings.desktopLyricsBackgroundColor, settings.desktopLyricsBold)
    services.desktopLyrics.setFontSize(settings.desktopLyricsFontSize)
    services.desktopLyrics.setBackgroundTransparency(settings.desktopLyricsBackgroundTransparency)
    return services.desktopLyrics.setVisible(visible)
  })
  ipcMain.on(IPC.desktopLyricsUpdate, (event, input) => {
    try {
      assertTrustedSender(event, services.getWindow(), services.isTrustedUrl)
      services.desktopLyrics.update(desktopLyricsPayloadSchema.parse(input))
    } catch {
      // Fire-and-forget updates are ignored if the sender or payload is invalid.
    }
  })

  if (!services.windowControlsRegistered) {
  handle(IPC.windowMinimize, () => services.getWindow()?.minimize())
  handle(IPC.windowToggleMaximize, () => {
    const window = services.getWindow()
    if (!window) return false
    if (window.isMaximized()) window.unmaximize()
    else window.maximize()
    return window.isMaximized()
  })
  handle(IPC.windowIsMaximized, () => services.getWindow()?.isMaximized() ?? false)
  handle(IPC.windowClose, () => services.getWindow()?.close())
  }
}

function assertTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent, window: BrowserWindow | null, isTrustedUrl: (url: string) => boolean): void {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('UNTRUSTED_IPC_SENDER')
  }
  if (!isTrustedUrl(event.senderFrame.url)) throw new Error('UNTRUSTED_IPC_ORIGIN')
}
