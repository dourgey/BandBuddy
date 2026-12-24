import { expect, it, vi } from 'vitest'

// Exercise the actual startup sequence using only in-memory stand-ins. Stop at
// the database recovery boundary, before opening a database or worker.
const harness = vi.hoisted(() => {
  let finishRecovery!: () => void
  let paint!: () => void
  const firstPaint = new Promise<void>(resolve => { paint = resolve })
  const recovered = new Promise<void>(resolve => { finishRecovery = resolve })
  return {
    firstPaint, paint, finishRecovery,
    quit: (): void => { throw new Error('exit handler missing') },
    recover: vi.fn(() => recovered), checkDatabase: vi.fn(() => true), prepare: vi.fn(),
    loadServices: vi.fn(), ensure: vi.fn(), failed: vi.fn()
  }
})
vi.mock('electron', () => ({
  app: {
    setName() {}, setPath() {}, getPath: () => '/fake', getVersion: () => 'test', setAppUserModelId() {},
    requestSingleInstanceLock: () => true, whenReady: async () => {}, on() {}
  },
  protocol: { registerSchemesAsPrivileged() {}, handle() {} },
  nativeTheme: { on() {} }, nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
  screen: { getCursorScreenPoint() {}, getDisplayNearestPoint: () => ({ workAreaSize: { width: 1440, height: 900 } }) },
  BrowserWindow: class {
    webContents = { setWindowOpenHandler() {}, on() {} }
    setMenuBarVisibility() {}
    once() {}
    on() {}
    async loadFile() {}
    async loadURL() {}
  }
}))
vi.mock('../src/main/app-icon.js', () => ({ APP_ICON_DATA_URL: '' }))
vi.mock('../src/main/paths.js', () => ({ AppPaths: class { localRoot = '/fake'; ensure = harness.ensure } }))
vi.mock('../src/main/startup-recovery.js', () => ({ StartupRecovery: class { begin() {} fail = harness.failed } }))
vi.mock('../src/main/startup.js', () => ({
  readStartupAppearance() {},
  StartupCoordinator: class { firstPaint = harness.firstPaint; register() {} snapshot() { return {} } }
}))
vi.mock('../src/main/window-state.js', () => ({ WindowState: class { restore() { return {} } track() {} } }))
vi.mock('../src/main/startup-storage.js', () => ({ checkStartupStorage: async () => {} }))
vi.mock('../src/main/database-recovery.js', () => ({ applyDatabaseRecovery: harness.recover }))
vi.mock('../src/main/diagnostics.js', () => ({ diagnostics: { initialize() {}, report: harness.failed } }))
vi.mock('../src/main/application-exit.js', () => ({
  ApplicationExit: class { constructor(actions: { begin: () => void }) { harness.quit = actions.begin } }
}))
vi.mock('../src/main/startup-services.js', () => {
  harness.loadServices()
  return {
    databaseNeedsPreparation: harness.checkDatabase, startDatabasePreparation: harness.prepare,
    ...Object.fromEntries(`BandBuddyDatabase Logger MediaService RuntimeManager BeatThisService DesktopLyricsWindow
      JobScheduler ExportService ImportService AudioHostClient RecordingService ArsenalService ARSENAL_MONITOR_EVENT
      RecordingPlaybackService RehearsalService RehearsalRecordingService LanService EnvironmentManager ENVIRONMENT_CHANGED
      AiService AiInformationReader AI_EVENT NativeAudioService NATIVE_AUDIO_EVENT RealtimeSeparationService REALTIME_EVENT
      REALTIME_LEVELS desktopRealtimeConfig registerIpc`.split(/\s+/).map(key => [key, undefined]))
  }
})

it('waits for paint before loading services and never starts preparation on exit during recovery', async () => {
  await import('../src/main/index.js')
  expect(harness.loadServices).not.toHaveBeenCalled()
  expect(harness.ensure).not.toHaveBeenCalled()
  harness.paint()
  await vi.waitFor(() => expect(harness.recover).toHaveBeenCalledOnce())
  expect(harness.loadServices).toHaveBeenCalledOnce()
  harness.quit()
  harness.finishRecovery()
  await new Promise(resolve => setImmediate(resolve))
  expect(harness.checkDatabase).not.toHaveBeenCalled()
  expect(harness.prepare).not.toHaveBeenCalled()
  expect(harness.failed).not.toHaveBeenCalled()
})
