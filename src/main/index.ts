import { StartupCoordinator, readStartupAppearance } from './startup.js'
import type {
  AiService, BandBuddyDatabase, BeatThisService, DatabasePreparation, DesktopLyricsWindow, EnvironmentManager,
  JobScheduler, LanService, Logger, MediaService, RealtimeSeparationService, RecordingService,
  RehearsalRecordingService, RuntimeManager
} from './startup-services.js'
import { normalizeAppearance, resolveTheme, themeBackground, type Appearance } from '@shared/appearance.js'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  safeStorage,
  screen,
  protocol,
  powerMonitor,
  Tray,
  type NativeImage
} from 'electron'
import { IPC } from '@shared/channels.js'
import { APP_ICON_DATA_URL } from './app-icon.js'
import { AppPaths } from './paths.js'
import { StartupRecovery } from './startup-recovery.js'
import { diagnostics } from './diagnostics.js'
import { DiagnosticError } from './diagnostic-errors.js'
import { checkStartupStorage } from './startup-storage.js'
import { applyDatabaseRecovery } from './database-recovery.js'
import { shutdownProcesses } from './process.js'
import { shutdownMediaAnalysis } from './media-analysis.js'
import { ApplicationExit } from './application-exit.js'
import { isTrustedRendererUrl } from './security.js'
import { WindowState, type WindowSize } from './window-state.js'

protocol.registerSchemesAsPrivileged([{
  scheme: 'bandbuddy-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
}])

app.setName('BandBuddy')
const smokeMode = process.env.BANDBUDDY_SMOKE === '1'
const benchmarkMode = process.env.BANDBUDDY_BENCHMARK === '1' && !app.isPackaged
const benchmarkPhases = new Set<string>()
function benchmarkMetric(phase: string): void {
  if (!benchmarkMode || benchmarkPhases.has(phase)) return
  benchmarkPhases.add(phase)
  process.stdout.write(`BAND_BUDDY_METRIC ${JSON.stringify({ phase })}\n`)
  if (['window-visible', 'library-interactive', 'backend-ready'].every(value => benchmarkPhases.has(value))) {
    const seconds = Number(process.env.BANDBUDDY_BENCHMARK_IDLE_SECONDS)
    if (developmentTestRoot && Number.isInteger(seconds) && seconds > 0 && seconds <= 86400) {
      void import('./idle-benchmark.js').then(module => module.sampleIdleProcesses(seconds))
    } else setTimeout(() => app.quit(), 50)
  }
}
const developmentTestRoot = smokeMode || !app.isPackaged ? process.env.BANDBUDDY_TEST_ROOT : undefined
app.setPath('userData', developmentTestRoot ? join(developmentTestRoot, 'appdata') : join(app.getPath('appData'), 'BandBuddy'))
const startupRecovery = new StartupRecovery(app.getPath('userData'), process.argv.includes('--safe-mode'))
diagnostics.initialize(app.getPath('userData'), app.getVersion())
if (startupRecovery.safeMode) app.disableHardwareAcceleration()
if (process.platform === 'win32') app.setAppUserModelId('com.bandbuddy.desktop')

let lan: LanService | null = null
const currentDirectory = fileURLToPath(new URL('.', import.meta.url))
const rendererFileUrl = pathToFileURL(join(currentDirectory, '../renderer/index.html')).href
const lyricsRendererFileUrl = pathToFileURL(join(currentDirectory, '../renderer/lyrics.html')).href
const trustedRendererUrl = (url: string): boolean => isTrustedRendererUrl(url, process.env.ELECTRON_RENDERER_URL, rendererFileUrl)
let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let database: BandBuddyDatabase | null = null
let logger: Logger | null = null
let scheduler: JobScheduler | null = null
let beatThis: BeatThisService | null = null
let runtimeManager: RuntimeManager | null = null
let realtimeSeparation: RealtimeSeparationService | null = null
let environmentManager: EnvironmentManager | null = null
let recording: RecordingService | null = null
let rehearsalRecording: RehearsalRecordingService | null = null
let desktopLyrics: DesktopLyricsWindow | null = null
let ai: AiService | null = null
let applicationIcon: NativeImage | null = null
let windowState: WindowState | null = null
const startupStarted = performance.now()
let servicesReady = false
function startupTiming(stage: string): void {
  const detail = { stage, elapsedMs: Math.round(performance.now() - startupStarted) }
  logger?.info('startup timing', detail)
  if (smokeMode) process.stdout.write(`BAND_BUDDY_STARTUP ${JSON.stringify(detail)}\n`)
}

function loadApplication(window: BrowserWindow): Promise<void> {
  return process.env.ELECTRON_RENDERER_URL
    ? window.loadURL(process.env.ELECTRON_RENDERER_URL)
    : window.loadFile(join(currentDirectory, '../renderer/index.html'))
}
let startup: StartupCoordinator | null = null
let databasePreparation: DatabasePreparation | null = null

const MIN_WINDOW_SIZE = { width: 800, height: 500 }
const DEFAULT_WINDOW_SIZE: WindowSize = { width: 1440, height: 960, maximized: false }

function getApplicationIcon(): NativeImage {
  if (applicationIcon) return applicationIcon
  applicationIcon = nativeImage.createFromDataURL(APP_ICON_DATA_URL)
  if (applicationIcon.isEmpty()) throw new Error('EMBEDDED_APP_ICON_INVALID')
  return applicationIcon
}

function emit(channel: string, payload?: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

function createWindow(paths: AppPaths): BrowserWindow {
  const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workAreaSize
  const limits = { width: Math.min(MIN_WINDOW_SIZE.width, workArea.width), height: Math.min(MIN_WINDOW_SIZE.height, workArea.height) }
  const state = new WindowState(join(paths.localRoot, 'window-state.json'), limits, workArea)
  windowState = state
  const restored = state.restore(DEFAULT_WINDOW_SIZE)
  const window = new BrowserWindow({
    width: restored.width,
    height: restored.height,
    minWidth: limits.width,
    minHeight: limits.height,
    show: false,
    frame: false,
    backgroundColor: themeBackground(resolveTheme(startup?.snapshot().appearance ?? normalizeAppearance(database?.getSettings().appearance), nativeTheme.shouldUseDarkColors)),
    icon: getApplicationIcon(),
    webPreferences: {
      preload: join(currentDirectory, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
      spellcheck: false
    }
  })
  window.setMenuBarVisibility(false)
  window.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName !== 'bandbuddy-video') return { action: 'deny' }
    const videoUrl = new URL('video.html', window.webContents.getURL()).href
    if (frameName !== 'bandbuddy-video' || url !== videoUrl) return { action: 'deny' }
    return { action: 'allow', overrideBrowserWindowOptions: {
      width: 960, height: 600, minWidth: 360, minHeight: 240, autoHideMenuBar: true,
      webPreferences: { preload: join(currentDirectory, '../preload/video.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false }
    } }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!trustedRendererUrl(url)) event.preventDefault()
  })
  window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (benchmarkMode && message.startsWith('BAND_BUDDY_METRIC ')) {
      try { const metric = JSON.parse(message.slice('BAND_BUDDY_METRIC '.length)); if (metric.phase === 'library-interactive') benchmarkMetric(metric.phase) } catch { /* Ignore unrelated diagnostic output. */ }
    }
    const logLevel = level >= 3 ? 'error' : level === 2 ? 'warn' : level === 0 ? 'debug' : 'info'
    logger?.capture(logLevel, 'renderer console', { message, line, sourceId })
  })
  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    if (!quitting) startupRecovery.fail('startup')
    logger?.capture('error', 'renderer preload failed', { preloadPath, error })
  })
  let rendererRecoveryAttempted = false
  window.webContents.on('render-process-gone', (_event, details) => {
    logger?.capture('error', 'renderer process exited', details)
    if (quitting) return
    startupRecovery.fail()
    const issue = diagnostics.report(new DiagnosticError('RENDER_PROCESS_GONE', `界面进程退出：${details.reason}`, { exitCode: details.exitCode, reason: details.reason }), 'startup', { component: 'startup', stage: '界面进程' })
    startup?.setState({ phase: 'failed', message: issue.message, issue, error: issue.evidence?.message })
    void diagnostics.flush()
    if (!rendererRecoveryAttempted && !window.isDestroyed()) { rendererRecoveryAttempted = true; window.webContents.reload() }
  })
  window.webContents.on('unresponsive', () => logger?.capture('warn', 'renderer became unresponsive'))
  state.track(window)
  window.once('ready-to-show', () => {
    if (quitting || window.isDestroyed()) return
    if (restored.maximized) window.maximize()
    window.show()
    startupTiming('window-visible')
    startup?.markVisible()
    benchmarkMetric('window-visible')
    if (smokeMode) process.stdout.write(`BAND_BUDDY_METRIC ${JSON.stringify({ phase: 'window-visible' })}\n`)
  })
  window.on('hide', () => emit(IPC.eventWindowHidden))
  window.webContents.on('render-process-gone', () => { void realtimeSeparation?.stop() })
  window.on('maximize', () => emit(IPC.eventWindowMaximizedChanged, true))
  window.on('unmaximize', () => emit(IPC.eventWindowMaximizedChanged, false))
  window.on('close', event => applicationExit.closeWindow(event))
  window.on('closed', () => {
    if (mainWindow !== window) return
    mainWindow = null
    if (!quitting) app.quit()
  })
  void loadApplication(window).catch(error => {
    if (quitting || window.isDestroyed()) return
    startupRecovery.fail('startup')
    logger?.error('application window load failed', error)
    diagnostics.report(error, 'startup', { component: 'startup', stage: '加载启动页面' })
  })
  // Interactive smoke runs use the same isolated storage, with the test driver controlling shutdown.
  if (smokeMode && process.env.BANDBUDDY_SMOKE_INTERACTIVE !== '1') {
    window.webContents.on('preload-error', (_event, preloadPath, error) => {
      process.stderr.write(`BAND_BUDDY_PRELOAD_ERROR ${preloadPath} ${String(error)}\n`)
    })
    window.webContents.on('console-message', (_event, level, message) => {
      process.stderr.write(`BAND_BUDDY_RENDERER_CONSOLE ${level} ${message}\n`)
    })
    window.webContents.on('did-finish-load', () => {

      void window.webContents.executeJavaScript(`(() => {
        if (!window.bandbuddy) return { apiType: typeof window.bandbuddy, body: document.body.innerText.slice(0, 300) }
         return Promise.all([
           window.bandbuddy.library.list(),
           window.bandbuddy.runtime.get(),
             window.bandbuddy.environment.check().then(() => window.bandbuddy.media.capabilities()),
             window.bandbuddy.environment.get(),
           window.bandbuddy.desktopLyrics.setVisible(true).then(() => {
             window.bandbuddy.desktopLyrics.update({
               title: 'Smoke test', artist: 'BandBuddy', currentLines: ['桌面歌词'], nextLines: ['同步正常'],
               progress: 0.5, playing: true
             })
             return window.bandbuddy.desktopLyrics.setVisible(false)
           }).then(() => true)
           ]).then(([songs, runtime, media, environment, desktopLyrics]) => ({
           apiType: typeof window.bandbuddy,
           namespaces: Object.keys(window.bandbuddy).sort(),
           songs: songs.length,
           runtime: runtime.status,
           ffmpegReady: media.ffmpegReady,
             ffmpegVerification: media.ffmpegVerification,
             environment: { phase: environment.phase, startup: environment.capabilities.startup },
           desktopLyrics
         }))
      })()`).then(async (result: { apiType?: string; diagnostics?: unknown; recovery?: unknown; mixer?: unknown }) => {
        if (developmentTestRoot && process.env.BANDBUDDY_VERIFY_MIXER === '1') {
          // Exercise the packaged streaming mixer and navigation in the
          // isolated smoke profile. This does not start an audio session.
          result.mixer = await window.webContents.executeJavaScript(`(async () => {
            const waitFor = async (read) => {
              for (let i = 0; i < 160; i++) {
                const value = read()
                if (value) return value
                await new Promise(resolve => setTimeout(resolve, 50))
              }
              throw new Error('MIXER_SMOKE_TIMEOUT')
            }
            const rooms = () => Array.from(document.querySelectorAll('nav.top-nav button'))
            const tab = await waitFor(() => rooms().find(button => button.textContent.trim() === '实时分轨' && !button.disabled))
            const navigation = rooms().map(button => button.textContent.trim())
            tab.click()
            const page = await waitFor(() => document.querySelector('.realtime-page'))
            const mixer = await waitFor(() => page.querySelector('.mix-strips'))
            const strips = [...mixer.querySelectorAll('fieldset')].map(strip => strip.getAttribute('aria-label'))
            const controls = page.querySelectorAll('select').length
            const config = (await window.bandbuddy.realtimeSeparation.state()).config
            const fixed = config.model === 'sprime-v2' && config.rate === 48000 && config.backend === 'auto'
            const clean = !page.querySelector('.rt-arsenal,.realtime-advanced,.realtime-model,.realtime-help')
            page.querySelector('button[aria-label="性能测试说明"]').click()
            const close = await waitFor(() => document.querySelector('[role="dialog"] button'))
            close.click()
            await waitFor(() => !document.querySelector('[role="dialog"]'))
            rooms().find(button => button.textContent.trim() === '军火库').click()
            await waitFor(() => page.hidden && page.isConnected && !page.getClientRects().length && document.querySelector('.arsenal-page'))
            tab.click()
            await waitFor(() => !page.hidden && page.isConnected && page.getClientRects().length && !document.querySelector('.arsenal-page'))
            return { navigation, strips, controls, fixed, clean, retainedMixer: document.querySelector('.mix-strips') === mixer }
          })()`)
        }
        if (environmentManager) {
          const destination = join(app.getPath('userData'), 'diagnostics-smoke.json')
          await environmentManager.exportDiagnostics(destination)
          const report = JSON.parse(await readFile(destination, 'utf8'))
          result.diagnostics = { schema: report.schema, events: report.events.length, issues: report.issues.length, summaryAvailable: typeof report.summary === 'string' }
          const paused = await environmentManager.pause()
          const checked = await environmentManager.check()
          result.recovery = { paused: paused.pausedByUser, recheckPreservesPause: checked.phase === 'paused', mediaVerified: checked.capabilities.media === 'ready' }
        }
        await writeFile(join(app.getPath('userData'), 'smoke-result.json'), JSON.stringify(result))
        process.stdout.write(`BAND_BUDDY_SMOKE ${JSON.stringify(result)}\n`)
        if (result.apiType !== 'object') process.exitCode = 1
        // Let the Windows integration test close the real main window after
        // the lyrics window has been created and hidden. A stuck test still exits.
        const waitForClose = developmentTestRoot && process.env.BANDBUDDY_SMOKE_TASKBAR_CLOSE === '1'
        setTimeout(() => app.quit(), waitForClose ? 30_000 : 50).unref()
      }).catch(async (error: unknown) => {
        await writeFile(join(app.getPath('userData'), 'smoke-result.json'), JSON.stringify({ error: String(error) })).catch(() => {})
        process.stderr.write(`BAND_BUDDY_SMOKE_FAILED ${String(error)}\n`)
        process.exitCode = 1
        setTimeout(() => app.quit(), 50)
      })
    })
  }
  return window
}

function createTray(paths: AppPaths): void {
  if (tray) return
  const show = (): void => {
    if (quitting) return
    if (!mainWindow) mainWindow = createWindow(paths)
    mainWindow.show()
  }
  tray = new Tray(getApplicationIcon().resize({ width: 20, height: 20 }))
  tray.setToolTip('BandBuddy')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 BandBuddy', click: show },
    { label: '查看任务', click: () => { show(); if (!quitting) emit(IPC.eventTasksChanged) } },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]))
  tray.on('double-click', show)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()
else {
  app.on('second-instance', () => {
    if (quitting || !mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  void app.whenReady().then(async () => {
    if (quitting) return
    startupRecovery.begin()
    const paths = new AppPaths()
    startup = new StartupCoordinator(readStartupAppearance(paths.databasePath), () => mainWindow, trustedRendererUrl, {
      safeMode: startupRecovery.safeMode, success: () => startupRecovery.success(), clear: () => startupRecovery.clear(),
      repairSystem: async () => {
        if (process.platform !== 'win32') throw new Error('请使用同版本安装包修复软件，曲库数据会保留。')
        try {
          const { ensureSystemRuntime } = await import('./system-runtime-recovery.js')
          await ensureSystemRuntime(paths, new AbortController().signal, { manual: true, onStage: message => startup?.setState({ message }) })
        }
        catch (error) {
          const issue = diagnostics.report(error, 'startup', { component: 'system-runtime', stage: '启动页系统组件修复' })
          startup?.setState({ message: issue.message, issue, error: issue.evidence?.message }); throw error
        }
        startup?.setState({ message: '系统组件已修复，请点击“重新打开”。', error: undefined })
      }
    })
    startup.register()
    nativeTheme.on('updated', () => {
      const appearance = startup?.snapshot().appearance ?? normalizeAppearance(null)
      if (appearance.theme !== 'system') return
      mainWindow?.setBackgroundColor(themeBackground(resolveTheme(appearance, nativeTheme.shouldUseDarkColors)))
      startup?.setState({ appearance })
      emit(IPC.eventAppearanceChanged, appearance)
      desktopLyrics?.setAppearance(appearance)
    })
    // Chromium snapshots handled schemes when the first document loads. Register
    // before creating the startup shell, while keeping service setup deferred.
    let mediaService: MediaService | null = null
    protocol.handle('bandbuddy-media', (request) => mediaService
      ? mediaService.handleProtocolRequest(request)
      : new Response('Media service is starting', { status: 503 }))
    mainWindow = createWindow(paths)
    // The shell has genuinely rendered and been shown before any migrations,
    // recovery updates or filesystem preparation begin.
    await startup.firstPaint
    if (quitting) return
    paths.ensure()
    const [services] = await Promise.all([
      import('./startup-services.js'),
      checkStartupStorage(paths)
    ])
    if (quitting) return
    const {
      databaseNeedsPreparation, startDatabasePreparation, BandBuddyDatabase, Logger, MediaService, RuntimeManager,
      BeatThisService, DesktopLyricsWindow, JobScheduler, ExportService, ImportService, AudioHostClient, RecordingService,
      ArsenalService, ARSENAL_MONITOR_EVENT, RecordingPlaybackService, RehearsalService, RehearsalRecordingService,
      LanService, EnvironmentManager, ENVIRONMENT_CHANGED, AiService, AiInformationReader, AI_EVENT, NativeAudioService,
      NATIVE_AUDIO_EVENT, RealtimeSeparationService, REALTIME_EVENT, REALTIME_LEVELS, desktopRealtimeConfig, registerIpc
    } = services
    await applyDatabaseRecovery(paths.dataRoot, paths.databasePath)
    if (quitting) return
    if (databaseNeedsPreparation(paths)) {
      databasePreparation = startDatabasePreparation(paths)
      try { await databasePreparation.ready }
      finally { databasePreparation = null }
    }
    if (quitting) return
    database = new BandBuddyDatabase(paths, { prepared: true })
    const appearance = normalizeAppearance(database.getSettings().appearance)
    startup.setState({ phase: 'initializing-services', appearance, message: '曲库已准备好，正在连接本地服务…' })
    mainWindow?.setBackgroundColor(themeBackground(resolveTheme(appearance, nativeTheme.shouldUseDarkColors)))
    const applicationLogger = new Logger(paths.logsRoot, database.getSettings().debugMode)
    logger = applicationLogger
    const media = new MediaService(paths, database, applicationLogger, capabilities => emit(IPC.eventMediaChanged, capabilities))
    mediaService = media
    const runtime = new RuntimeManager(paths, database, applicationLogger)
    runtimeManager = runtime
    beatThis = new BeatThisService(paths, database, runtime)
    media.bpmPredictor = (ffmpeg, inputs) => beatThis!.detect(ffmpeg, inputs)
    const developmentLyricsUrl = process.env.ELECTRON_RENDERER_URL
      ? new URL('lyrics.html', process.env.ELECTRON_RENDERER_URL.endsWith('/') ? process.env.ELECTRON_RENDERER_URL : `${process.env.ELECTRON_RENDERER_URL}/`).href
      : null
    desktopLyrics = new DesktopLyricsWindow({
      preloadPath: join(currentDirectory, '../preload/lyrics.cjs'),
      rendererUrl: developmentLyricsUrl ?? lyricsRendererFileUrl,
      logger: applicationLogger,
      appearance: () => normalizeAppearance(database?.getSettings().appearance)
    })
    createTray(paths)

    const emitLibrary = (): void => emit(IPC.eventLibraryChanged)
    const emitGuitarSplitCompleted = (songId: string): void => emit(IPC.eventGuitarSplitCompleted, songId)
    const emitTasks = (jobId?: string): void => {
      const job = jobId ? database?.listTaskSummaries(jobId)[0] : null
      if (job) emit(IPC.eventTasksChanged, job)
      else emit(IPC.eventTasksChanged)
    }
    const emitSettings = (): void => emit(IPC.eventSettingsChanged, database?.getSettings())
    const emitAppearance = (appearance: Appearance): void => {
      startup?.setState({ appearance })
      mainWindow?.setBackgroundColor(themeBackground(resolveTheme(appearance, nativeTheme.shouldUseDarkColors)))
      emit(IPC.eventAppearanceChanged, appearance)
      desktopLyrics?.setAppearance(appearance)
      lan?.appearanceChanged(appearance)
    }
    const emitMedia = (): void => emit(IPC.eventMediaChanged, media.capabilities())
    const emitRehearsals = (): void => emit(IPC.eventRehearsalsChanged)
    let liveMonitor = false
    scheduler = new JobScheduler(paths, database, runtime, media, applicationLogger, emitTasks, emitLibrary, emitGuitarSplitCompleted,
      result => emit(IPC.eventVocalSplitCompleted, result), () => Boolean(recording?.isActive() || rehearsalRecording?.isActive() || liveMonitor || realtimeSeparation?.active))
    if (runtime.getInfo().nativeSix) database.unblockBaseJobs()
    const kickJobs = (): void => {
      scheduler?.kick()
      if (database?.hasBlockedSeparationJobs()) {
        void runtime.ensureDetected().catch(error => applicationLogger.error('runtime detection failed', error))
      }
    }
    const exporter = new ExportService(paths, database, media, applicationLogger, emitTasks, () => scheduler?.kick())
    scheduler.setExporter(exporter)
    const imports = new ImportService(paths, database, media, runtime, applicationLogger, () => { emitLibrary(); emitTasks() }, kickJobs)
    const audioHost = new AudioHostClient(paths, applicationLogger)
    recording = new RecordingService(
      paths,
      database,
      media,
      audioHost,
      applicationLogger,
      (state) => { emit(IPC.eventRecordingState, state); if (state.phase === 'preparing') environmentManager?.deferForLiveAudio(); if (['idle', 'failed'].includes(state.phase)) scheduler?.kick() },
      (meter) => emit(IPC.eventRecordingMeter, meter),
      emitLibrary,
      (title, count, failed) => {
        if (quitting || smokeMode || benchmarkMode) return
        try {
          if (!Notification.isSupported()) return
          const body = [count ? `已恢复 ${count} 段录音，可在练习室的录音轨中回放。` : '',
            failed ? `${failed} 段录音未能恢复，已保留现场文件。重新打开歌曲可重试。` : ''].join('')
          new Notification({ title: `录音恢复 · ${title}`, body, silent: true }).show()
        } catch (error) { applicationLogger.warn('recording recovery notification unavailable', error) }
      }
    )
    const arsenal = new ArsenalService(paths, database, media, audioHost, recording, state => { liveMonitor = state.active; emit(ARSENAL_MONITOR_EVENT, state); if (state.active) environmentManager?.deferForLiveAudio(); else scheduler?.kick() }, emitLibrary, () => rehearsalRecording?.isActive() ?? false,
      () => realtimeSeparation?.activeRoute ?? null)
    const recordingPlayback = new RecordingPlaybackService(paths, database, media, arsenal, audioHost)
    media.arsenalOutput = request => arsenal.outputTransport.response(request)
    media.recordingPlayback = (request, takeId, pitch) => recordingPlayback.response(request, takeId, pitch)
    recording.playback = recordingPlayback
    exporter.recordingPlayback = recordingPlayback
    recording.arsenal = arsenal
    exporter.arsenal = arsenal
    const rehearsals = new RehearsalService(paths, database, emitRehearsals)
    rehearsalRecording = new RehearsalRecordingService(
      paths,
      database,
      media,
      audioHost,
      applicationLogger,
      () => recording?.isActive() ?? false,
      (state) => { emit(IPC.eventRehearsalRecordingState, state); if (state.phase === 'preparing') environmentManager?.deferForLiveAudio(); if (['idle', 'failed'].includes(state.phase)) scheduler?.kick() },
      (meter) => emit(IPC.eventRehearsalRecordingMeter, meter),
      emitRehearsals
    )
    rehearsalRecording.playback = recordingPlayback
    rehearsalRecording.arsenal = arsenal

    lan = new LanService(database, media, paths, applicationLogger, join(currentDirectory, '../renderer'))
    environmentManager = new EnvironmentManager(paths, runtime, media, applicationLogger, app.getVersion(),
      () => Boolean(recording?.isActive() || rehearsalRecording?.isActive() || arsenal.monitorState().active || realtimeSeparation?.active),
      startupRecovery.safeMode, smokeMode || benchmarkMode, { inspectAudio: signal => audioHost.inspect(database!.getSettings().recordingAudio, signal) })
    environmentManager.onChanged(state => emit(ENVIRONMENT_CHANGED, state))
    audioHost.onEvent(event => {
      if (event.event === 'crashed' || event.event === 'error') environmentManager?.reportAudioFailure(new DiagnosticError(event.data.error.split(':')[0]!, event.data.error, { native: event.data.evidence }))
      if (event.event === 'opened') environmentManager?.reportAudioSuccess(`设备流已打开：${event.data.sampleRate} Hz，${event.data.bufferFrames} 帧缓冲`)
    })
    const stopCapture = async (): Promise<void> => {
      const failures: unknown[] = []
      try { await arsenal.stopMonitor() } catch (error) { failures.push(error) }
      try { if (rehearsalRecording?.isActive()) await rehearsalRecording.stop() } catch (error) { failures.push(error) }
      try { if (recording?.isActive()) await recording.finishForTransition() } catch (error) { failures.push(error) }
      if (failures.length) throw new AggregateError(failures, 'AUDIO_STOP_INCOMPLETE')
    }
    let topologyCheck: Promise<void> | null = null
    const devicesChanged = (): Promise<void> => {
      realtimeSeparation?.devicesChanged()
      if (topologyCheck) return topologyCheck
      if (startupRecovery.safeMode || !(recording?.isActive() || rehearsalRecording?.isActive() || arsenal.monitorState().active)) return Promise.resolve()
      topologyCheck = (async () => {
        try { if (await audioHost.topologyChanged(database!.getSettings().recordingAudio)) { await stopCapture(); environmentManager?.reportAudioFailure('DEVICE_CHANGED') } }
        catch (error) { await stopCapture().catch(() => {}); environmentManager?.reportAudioFailure(error) }
      })().finally(() => { topologyCheck = null })
      return topologyCheck
    }
    powerMonitor.on('suspend', () => { void environmentManager?.suspend(); void stopCapture().catch(error => applicationLogger.warn('capture stopped for sleep', error)) })
    powerMonitor.on('resume', () => { void environmentManager?.startAutomatically().catch(error => applicationLogger.warn('environment resume deferred', error)) })
    ai = new AiService(join(paths.dataRoot, 'ai-chat.db'), {
      encrypt: token => {
        if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw new Error('系统密钥存储不可用，暂时无法安全保存 Token。')
        return safeStorage.encryptString(token).toString('base64')
      },
      decrypt: value => safeStorage.decryptString(Buffer.from(value, 'base64'))
    }, event => emit(AI_EVENT, event), (url, options) => net.fetch(url instanceof URL ? url.toString() : url, options), undefined, new AiInformationReader({
      application: () => ({ name: app.getName(), version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch, safeMode: startupRecovery.safeMode }),
      settings: () => database!.getSettings(),
      devices: () => recording!.devices(),
      separation: () => ({ runtime: runtime.getInfo(), environment: environmentManager!.get(), jobs: database!.listTaskSummaries(undefined, false, 20) }),
      diagnostics: () => diagnostics.snapshot(), logsRoot: paths.logsRoot,
      flushLogs: () => applicationLogger.flush()
    }))
    let nativePlaying = false
    const nativeAudio = new NativeAudioService(paths, database, media, audioHost, arsenal, state => {
      nativePlaying = state.playing
      emit(NATIVE_AUDIO_EVENT, state)
    })
    realtimeSeparation = new RealtimeSeparationService(paths, database, runtime,
      state => { emit(REALTIME_EVENT, state); if (state.phase !== 'idle' && state.phase !== 'failed') environmentManager?.deferForLiveAudio() },
      () => Boolean(recording?.isActive() || rehearsalRecording?.isActive() || (audioHost.isTestSession() && !arsenal.ownsMonitorSession)),
      () => Boolean(scheduler?.isBusy() || media.isModelBusy()), () => scheduler?.kick(),
      levels => { if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) emit(REALTIME_LEVELS, levels) },
      config => arsenal.assertRealtimeCompatible(config), desktopRealtimeConfig)
    powerMonitor.on('suspend', () => { void realtimeSeparation?.invalidate('系统已休眠，恢复后请确认音频设备') })
    recording.beforeDeleteTake = takeId => nativeAudio.releaseRecording(takeId)
    registerIpc({
      realtimeSeparation,
      ai,
      environment: environmentManager,
      devicesChanged,
      windowControlsRegistered: true,
      arsenal,
      audioPlugins: audioHost.plugins,
      nativeAudio,
      lan,
      getWindow: () => mainWindow,
      database,
      imports,
      jobs: scheduler,
      runtime,
      media,
      exporter,
      recording,
      rehearsals,
      rehearsalRecording,
      desktopLyrics,
      logger: applicationLogger,
      isTrustedUrl: trustedRendererUrl,
      emitSettings,
      emitAppearance,
      emitLibraryUpdate: (update) => emit(IPC.eventLibraryUpdated, update),
      emitLibrary,
      emitTasks
    })
    startup.setState({ phase: 'ready', message: '正在打开曲库…' })
    runtime.onChange((info) => emit(IPC.eventRuntimeChanged, info))
    servicesReady = true
    startupTiming('services-ready')
    benchmarkMetric('backend-ready')
    if (!startupRecovery.safeMode) {
      recording.startBackgroundRecovery(() => Boolean(quitting || rehearsalRecording?.isActive() || liveMonitor || realtimeSeparation?.active
        || (nativePlaying && audioHost.hasActiveTimeline())))
    }
    kickJobs()
    applicationLogger.info('application ready', { version: app.getVersion(), packaged: app.isPackaged })
  }).catch(error => {
    if (quitting) return
    startupRecovery.fail('startup')
    const message = error instanceof Error ? error.message : String(error)
    logger?.error('application startup failed', error)
    process.stderr.write(`BAND_BUDDY_STARTUP_FAILED ${message}\n`)
    const issue = diagnostics.report(error, 'startup', { component: 'startup', stage: startup?.snapshot().phase ?? '创建启动窗口' })
    startup?.setState({ phase: 'failed', message: issue.message, error: issue.evidence?.message, issue })
    void diagnostics.flush()
  })
}

app.on('activate', () => {
  if (quitting) return
  if (!servicesReady) { mainWindow?.show(); return }
  if (!mainWindow) {
    const paths = new AppPaths()
    mainWindow = createWindow(paths)
  } else mainWindow.show()
})

const applicationExit = new ApplicationExit({
  quit: () => app.quit(),
  exit: () => app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0),
  keepInTray: () => Boolean(tray && !tray.isDestroyed() && database?.hasActiveJobs() && database.getSettings().closeToTrayWhileWorking),
  stopForTray: async () => {
    if (realtimeSeparation?.active) await realtimeSeparation.stop()
    if (recording?.arsenal?.ownsMonitorSession) await recording.arsenal.stopMonitor()
    if (rehearsalRecording?.isActive()) await rehearsalRecording.stop()
    if (recording?.isActive()) await recording.finishForTransition()
  },
  hideInTray: () => {
    mainWindow?.hide()
    tray?.displayBalloon?.({ title: 'BandBuddy 仍在工作', content: '音频任务会在后台继续运行。' })
  },
  begin: () => { quitting = true },
  capturing: () => Boolean(recording?.isActive() || rehearsalRecording?.isActive() || recording?.arsenal?.hasQuickCapture),
  early: {
    window: () => mainWindow?.hide(),
    bounds: () => windowState?.flush(),
    lyrics: () => desktopLyrics?.destroy(),
    startup: () => startup?.cancelWait(),
    launchCounter: () => { if (startup?.snapshot().phase !== 'failed') startupRecovery.cancelLaunch() },
    scheduler: () => scheduler?.interruptForExit(),
    installation: () => runtimeManager?.cancelInstall(),
    preparation: () => databasePreparation?.cancel(),
    realtime: () => realtimeSeparation?.shutdown()
  },
  audio: {
    monitor: () => recording?.arsenal?.ownsMonitorSession ? recording.arsenal.stopMonitor() : undefined,
    rehearsal: () => rehearsalRecording?.shutdown(true),
    recording: () => recording?.shutdown(true)
  },
  workers: {
    lan: () => lan?.setEnabled(false),
    environment: () => environmentManager?.shutdown(),
    runtime: () => runtimeManager?.shutdown(),
    jobs: () => scheduler?.shutdown(),
    beatThis: () => beatThis?.shutdown(),
    analysis: shutdownMediaAnalysis,
    processes: shutdownProcesses,
    ai: () => ai?.shutdown()
  },
  flush: { logs: () => logger?.flush(), diagnostics: () => diagnostics.flush() },
  release: {
    services: () => {
      lan = null
      rehearsalRecording = null
      recording = null
      runtimeManager = null
      databasePreparation = null
    },
    lyrics: () => { desktopLyrics?.destroy(); desktopLyrics = null },
    database: () => { database?.close(); database = null },
    tray: () => { tray?.destroy(); tray = null }
  },
  report: (stage, error) => logger?.error(`shutdown failed: ${stage}`, error)
})

app.on('window-all-closed', () => { if (!quitting) app.quit() })
app.on('before-quit', event => applicationExit.beforeQuit(event))
app.on('will-quit', () => applicationExit.willQuit())
