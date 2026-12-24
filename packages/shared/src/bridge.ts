import type { StartupApi } from './startup.js'
import type { EnvironmentApi } from './environment.js'
import type { AppearanceApi } from './appearance.js'
import type { LibraryPageInput, LibraryPageResult, LibraryUpdate, ReconcileAudioRequest } from './domain.js'
import type { ArsenalApi } from './arsenal.js'
import type { AudioPluginsApi } from './audio-plugins.js'
import type { NativeAudioApi } from './native-audio.js'
import type { AiApi } from './ai.js'
import type {
  ImportStemsOptions,
  LanStatus,
  AppSettings,
  BpmDetectionResult,
  DesktopLyricsPayload,
  ExportFormat,
  ExportRequest,
  ExportResult,
  ImportResult,
  ImportSourceOptions,
  JobRecord,
  PlaybackSong,
  MediaCapabilities,
  MusicalKeyAnalysis,
  MusicalKeySource,
  PracticeState,
  RecordingDeviceInfo,
  RecordingMeter,
  RecordingStartRequest,
  RecordingState,
  RecordingTake,
  RecordingTrackState,
  RuntimeInfo,
  SongDetail,
  SongSummary,
  SourceChoice,
  StoragePaths
} from './domain.js'
import type { VocalSplitCompleted } from './domain.js'
import type {
  RehearsalRecordingStartRequest,
  RehearsalRecordingState,
  RehearsalRecordingTake,
  RehearsalRecordingTrackState,
  RehearsalSetDetail,
  RehearsalSetSummary,
  SaveRehearsalRequest
} from './rehearsal.js'

export type Unsubscribe = () => void

export interface BandBuddyApi {
  realtimeSeparation: import('./realtime-separation.js').RealtimeSeparationApi
  scores?: import('./scores.js').ScoreApi
  ai?: AiApi
  environment?: EnvironmentApi
  startup?: StartupApi
  appearance: AppearanceApi
  arsenal: ArsenalApi
  audioPlugins?: AudioPluginsApi
  nativeAudio?: NativeAudioApi
  library: {
    listPage(input?: LibraryPageInput): Promise<LibraryPageResult>
    listPlaybackSongs(): Promise<PlaybackSong[]>
    onUpdated(callback: (update: LibraryUpdate) => void): Unsubscribe
    list(input?: { query?: string; filter?: 'all' | 'favorite' | 'processing' | 'recent' }): Promise<SongSummary[]>
    get(songId: string): Promise<SongDetail | null>
    getPathForFile(file: File): string
    chooseStems(mode?: 'files' | 'folder'): Promise<SourceChoice[]>
    importStems(options: ImportStemsOptions): Promise<ImportResult>
    chooseSource(): Promise<SourceChoice | null>
    importSource(options: ImportSourceOptions): Promise<ImportResult>
    importLyrics(songId: string): Promise<SongDetail | null>
    update(input: { id: string; patch: { title?: string; artist?: string; favorite?: boolean; bpm?: number | null; beatOffsetMs?: number; musicalKey?: string | null; musicalKeySource?: MusicalKeySource | null; timeSignature?: string | null } }): Promise<SongDetail>
    delete(songId: string): Promise<void>
    openLocation(songId: string): Promise<void>
    versions(songId: string): Promise<import('./domain.js').SeparationVersion[]>
    selectVersion(songId: string, version: string): Promise<void>
    refine(songId: string, group: 'vocals' | 'guitar', quality: 'fast' | 'high'): Promise<string>
    reSeparate(songId: string, mode?: import('./domain.js').SeparationMode): Promise<string>
    requestGuitarSplit(songId: string): Promise<string | null>
    requestVocalSplit(songId: string): Promise<string | null>
    savePractice(state: PracticeState): Promise<void>
    onChanged(callback: () => void): Unsubscribe
    onGuitarSplitCompleted(callback: (songId: string) => void): Unsubscribe
    onVocalSplitCompleted(callback: (result: VocalSplitCompleted) => void): Unsubscribe
  }
  tasks: {
    list(options?: { activeOnly?: boolean; limit?: number }): Promise<JobRecord[]>
    cancel(jobId: string): Promise<void>
    retry(jobId: string, useCpu?: boolean): Promise<void>
    clearFinished(): Promise<void>
    onChanged(callback: (job?: JobRecord) => void): Unsubscribe
  }
  runtime: {
    get(): Promise<RuntimeInfo>
    detect(): Promise<RuntimeInfo>
    install(): Promise<RuntimeInfo>
    cancel(): Promise<void>
    repair(): Promise<RuntimeInfo>
    remove(includeModels?: boolean): Promise<void>
    clearModel(): Promise<void>
    onChanged(callback: (runtime: RuntimeInfo) => void): Unsubscribe
  }
  lan: {
    status(): Promise<LanStatus>
    setEnabled(enabled: boolean): Promise<LanStatus>
  }
  settings: {
    reconcileAudio(input: ReconcileAudioRequest): Promise<AppSettings>
    playbackCacheUsage(): Promise<number>
    clearPlaybackCache(): Promise<number>
    storageUsage(): Promise<import('./storage.js').StorageUsage>
    get(): Promise<AppSettings>
    chooseDataRoot(currentLibraryRoot?: string): Promise<StoragePaths | null>
    update(settings: AppSettings): Promise<AppSettings>
    setDebugMode(enabled: boolean): Promise<AppSettings>
    revealDebugLog(): Promise<void>
    onChanged(callback: (settings: AppSettings) => void): Unsubscribe
  }
  media: {
    prepareOutputDevice(deviceName: string | null): Promise<boolean>
    capabilities(): Promise<MediaCapabilities>
    detectBpm(songId: string): Promise<BpmDetectionResult>
    detectKey(songId: string): Promise<MusicalKeyAnalysis>
    onChanged(callback: (capabilities: MediaCapabilities) => void): Unsubscribe
  }
  export: {
    choosePath(kind: 'stems' | 'mix', format: ExportFormat, songTitle: string): Promise<string | null>
    start(request: ExportRequest): Promise<ExportResult>
  }
  recording: {
    state(): Promise<RecordingState>
    devices(): Promise<RecordingDeviceInfo[]>
    startTest(): Promise<void>
    stopTest(): Promise<void>
    start(request: RecordingStartRequest): Promise<{ sessionId: string }>
    stop(): Promise<RecordingTake | null>
    cancel(): Promise<void>
    updateTake(input: { takeId: string; name?: string; alignmentOffsetMs?: number }): Promise<RecordingTake>
    deleteTake(takeId: string): Promise<void>
    selectTake(input: { recordingTrackId: string; takeId: string | null }): Promise<void>
    deleteTrack(recordingTrackId: string): Promise<void>
    createTrack(songId: string): Promise<RecordingTrackState>
    updateTrack(input: {
      recordingTrackId: string
      patch: Partial<Pick<RecordingTrackState, 'name' | 'gainDb' | 'muted' | 'solo'>>
    }): Promise<RecordingTrackState>
    onState(callback: (state: RecordingState) => void): Unsubscribe
    onMeter(callback: (meter: RecordingMeter) => void): Unsubscribe
  }
  rehearsals: {
    list(): Promise<RehearsalSetSummary[]>
    get(rehearsalId: string): Promise<RehearsalSetDetail | null>
    create(name?: string): Promise<RehearsalSetDetail>
    save(request: SaveRehearsalRequest): Promise<RehearsalSetDetail>
    duplicate(input: { rehearsalId: string; revisionId?: string }): Promise<RehearsalSetDetail>
    delete(rehearsalId: string): Promise<void>
    createTrack(rehearsalId: string): Promise<RehearsalRecordingTrackState>
    updateTrack(input: {
      recordingTrackId: string
      patch: Partial<Pick<RehearsalRecordingTrackState, 'name' | 'gainDb' | 'muted' | 'solo'>>
    }): Promise<RehearsalRecordingTrackState>
    selectTake(input: { recordingTrackId: string; takeId: string | null }): Promise<void>
    updateTake(input: { takeId: string; name?: string; alignmentOffsetMs?: number }): Promise<RehearsalRecordingTake>
    deleteTake(takeId: string): Promise<void>
    recordingState(): Promise<RehearsalRecordingState>
    startRecording(request: RehearsalRecordingStartRequest): Promise<{ sessionId: string }>
    pauseRecording(): Promise<void>
    resumeRecording(): Promise<void>
    stopRecording(): Promise<RehearsalRecordingTake | null>
    cancelRecording(): Promise<void>
    onChanged(callback: () => void): Unsubscribe
    onRecordingState(callback: (state: RehearsalRecordingState) => void): Unsubscribe
    onMeter(callback: (meter: RecordingMeter) => void): Unsubscribe
  }
  desktopLyrics: {
    setVisible(visible: boolean): Promise<void>
    update(payload: DesktopLyricsPayload): void
  }
  window: {
    minimize(): Promise<void>
    toggleMaximize(): Promise<boolean>
    isMaximized(): Promise<boolean>
    close(): Promise<void>
    onHidden(callback: () => void): Unsubscribe
    onMaximizedChange(callback: (maximized: boolean) => void): Unsubscribe
  }
}

export interface DesktopLyricsRendererApi {
  appearance: Pick<AppearanceApi, 'get' | 'onChanged'>
  onUpdate(callback: (payload: DesktopLyricsPayload) => void): Unsubscribe
}
