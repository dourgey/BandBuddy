import { allowAudioAction, getRecordingSession, isRecordingLocked, publishRecordingState, registerRecordingControls, useRecordingSession } from './recording-session.js'
import { BackgroundRecording } from './components/BackgroundRecording.js'
import { claimAudioSession, isAudioSessionCurrent, pauseAudioSession, releaseAudioSession, useAudioSession } from './audio-session.js'
import { BackgroundTransport } from './components/BackgroundTransport.js'
import { useLibraryQueries } from './library-queries.js'
import { useTaskFeed } from './task-feed.js'
import { useSongLoading } from './use-song-loading.js'
import type { Room } from './navigation.js'
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Library, Plus } from 'lucide-react'
import {
  GUITAR_SPLIT_STEMS,
  VOCAL_SPLIT_STEMS,
  type VocalSplitCompleted,
  getStemTypeFromTrackOrderKey,
  isStemVisible,
  normalizeSelectedStemForGuitarMode,
  normalizeTrackOrder,
  type AppSettings,
  type DesktopLyricsPayload,
  type PracticeState,
  type RecordingState,
  type RecordingTake,
  type RecordingTrackState,
  type SongDetail,
  type SongSummary,
  type StemType
} from '@shared/domain.js'
import { shortcutMix } from './practice-shortcuts.js'
import { practiceMix } from '@shared/practice-mix.js'
import { lyricFrameAt, lyricWordFrame } from '@shared/lyrics.js'
import { LoopTrainer } from '@shared/practice-training.js'
import { nextLoopState, restartPositionMs } from '@shared/playback.js'
import { MultiTrackAudioEngine } from './audio-engine.js'
import { PracticePersistence } from './practice-persistence.js'
import { confirmAction } from './components/ui/confirm.js'
import { Header } from './components/Header.js'
import { EnvironmentStatus, ENVIRONMENT_SETTINGS_EVENT } from './components/EnvironmentStatus.js'
import { PlayerBar } from './components/PlayerBar.js'
import { usePlayerStore, useRecordingMeterStore } from './player-store.js'
import { LibraryPage } from './pages/LibraryPage.js'
const PracticeRoom = lazy(() => import('./pages/PracticeRoom.js').then((module) => ({ default: module.PracticeRoom })))
const RehearsalRoom = lazy(() => import('./pages/RehearsalRoom.js').then((module) => ({ default: module.RehearsalRoom })))
const ArsenalPage = lazy(() => import('./pages/ArsenalPage.js').then((module) => ({ default: module.ArsenalPage })))
import { GlobalMonitor } from './arsenal/GlobalMonitor.js'
import { loadStartupAudioSettings, reconcileStartupAudioSettings } from './startup-audio-devices.js'
import { clamp, formatTime, isCancellationError, mixerMutePatch, toUserErrorMessage } from './utils.js'
import './playback-media.css'

const ImportDialog = lazy(() => import('./components/Dialogs.js').then((m) => ({ default: m.ImportDialog })))
const EqWindow = lazy(() => import('./components/EqWindow.js').then(module => ({ default: module.EqWindow })))
const ExportDialog = lazy(() => import('./components/Dialogs.js').then((m) => ({ default: m.ExportDialog })))
const MetadataDialog = lazy(() => import('./components/Dialogs.js').then((m) => ({ default: m.MetadataDialog })))
const SettingsDrawer = lazy(() => import('./components/Dialogs.js').then((m) => ({ default: m.SettingsDrawer })))
const SettingsLoading = lazy(() => import('./components/Dialogs.js').then((m) => ({ default: m.SettingsLoading })))
const AppearanceDialog = lazy(() => import('./components/Dialogs.js').then(m => ({ default: m.AppearanceDialog })))
const TasksDrawer = lazy(() => import('./components/TasksDrawer.js'))
const SongActionsDialog = lazy(() => import('./components/Dialogs.js').then((m) => ({ default: m.SongActionsDialog })))
const RealtimeSeparation = lazy(() => import('./pages/RealtimeSeparation.js'))

const previewParams = new URLSearchParams(location.search)
const fixtureMode = import.meta.env.DEV && previewParams.has('fixtures')
const fixtureGuitarPreview = import.meta.env.DEV ? previewParams.get('guitarSplit') : null

function PracticeSaveWarning({ persistence, songId }: { persistence: PracticePersistence; songId: string }) {
  const failed = useSyncExternalStore(persistence.subscribe, () => persistence.getStatus(songId) === 'error')
  if (!failed) return null
  return <div role="alert" className="toast practice-save-warning">
    <AlertTriangle size={16} />练习设置还没保存，请在退出前重试。
    <button onClick={() => void persistence.flush(songId).catch(() => undefined)}>重试保存</button>
  </div>
}

export default function App(): React.JSX.Element {
  const client = useQueryClient()
  const [audioEngine] = useState(() => new MultiTrackAudioEngine({ applySongEq: true, nativeTransport: true }))
  const engine = useRef(audioEngine)
  const trainer = useRef(new LoopTrainer())
  const [practicePersistence] = useState(() => new PracticePersistence(snapshot => window.bandbuddy.library.savePractice(snapshot)))
  const rehearsalSave = useRef<(() => Promise<boolean>) | null>(null)
  const [eqOpen, setEqOpen] = useState(false)
  const [view, setView] = useState<Room>('library')
  const [realtimeInArsenal, setRealtimeInArsenal] = useState(false)
  const realtimeMounted = view === 'realtime' || (view === 'arsenal' && realtimeInArsenal)
  const [activeRehearsalId, setActiveRehearsalId] = useState<string | null>(null)
  const [rehearsalReturn, setRehearsalReturn] = useState<{
    rehearsalId: string
    itemId: string
    scrollTop: number
  } | null>(null)
  const audioSession = useAudioSession()
  const recordingSession = useRecordingSession()
  const globallyRecording = Boolean(recordingSession)
  const pendingVocalRefresh = useRef<VocalSplitCompleted | null>(null)
  useEffect(() => { if (globallyRecording) pauseAudioSession() }, [globallyRecording])
  const recordingStartGeneration = useRef(0)
  const recordingStateRevision = useRef(0)
  const recordingOperation = useRef<number | null>(null)
  const recordingStartPending = useRef(false)
  const nativeRecordingRequested = useRef(false)
  const recordingCancelRequested = useRef(false)
  const authoritativeRecordingState = useRef<RecordingState | null>(null)
  const [rehearsalVisited, setRehearsalVisited] = useState(false)
  useEffect(() => { if (view === 'rehearsal') setRehearsalVisited(true) }, [view])
  const [rehearsalRecordingLocked, setRehearsalRecordingLocked] = useState(false)
  const { songsQuery, practiceSongsQuery, recentQuery, controls, setQueueOpen } = useLibraryQueries(view, fixtureMode)
  const [droppedFiles, setDroppedFiles] = useState<File[] | undefined>()
  const [importOpen, setImportOpen] = useState(false)
  const [tasksOpen, setTasksOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [environmentSettingsCategory, setEnvironmentSettingsCategory] = useState<'network' | 'storage' | 'audio' | 'separation'>()
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [metadataOpen, setMetadataOpen] = useState(false)
  const [metadataSong, setMetadataSong] = useState<SongDetail | null>(null)
  const [songActionsOpen, setSongActionsOpen] = useState(false)
  const [actionSong, setActionSong] = useState<SongSummary | null>(null)
  const [toast, setToast] = useState('')
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 6500)
    return () => clearTimeout(timer)
  }, [toast])
  useEffect(() => {
    const open = (event: Event): void => {
      const category = (event as CustomEvent).detail
      if (!['network', 'storage', 'audio'].includes(category)) return
      if (globallyRecording || rehearsalRecordingLocked) { setToast('请在录音结束后调整设备、网络或存储设置'); return }
      setEnvironmentSettingsCategory(category); setSettingsOpen(true)
    }
    window.addEventListener(ENVIRONMENT_SETTINGS_EVENT, open)
    return () => window.removeEventListener(ENVIRONMENT_SETTINGS_EVENT, open)
  }, [globallyRecording, rehearsalRecordingLocked])
  const [guitarSplitJob, setGuitarSplitJob] = useState<{ songId: string; jobId: string } | null>(null)
  const [vocalSplitRequestSongId, setVocalSplitRequestSongId] = useState<string | null>(null)
  const [guitarSplitReadySongId, setGuitarSplitReadySongId] = useState<string | null>(null)
  const [fixtureGuitarReadyDismissed, setFixtureGuitarReadyDismissed] = useState(false)
  const [countInRemaining, setCountInRemaining] = useState(0)
  const [playbackStarting, setPlaybackStarting] = useState(false)
  const playbackRequestGeneration = useRef(0)
  const [availableOutputChannelPairs, setAvailableOutputChannelPairs] = useState(fixtureMode ? 6 : 1)
  const [recordingState, setRecordingState] = useState<RecordingState>({
    target: 'song',
    phase: 'idle', sessionId: null, songId: null, recordingTrackId: null, sourcePositionMs: 0, countInRemaining: 0,
    sampleRate: 0, bufferFrames: 0, latencyMs: 0, xruns: 0, splitDevices: false, message: '', error: null
  })
  const setRecordingMeter = useRecordingMeterStore.getState().setMeter
  const recordingWasActive = useRef(false)
  const recordingCompletion = useRef<{ trackId: string; previousTakeId: string | null } | null>(null)
  const auditionedTake = useRef<string | null>(null)
  const [revealTakeId, setRevealTakeId] = useState<string | null>(null)
  const songRefreshRevision = useRef(0)
  const recordingWrites = useRef(new Map<string, Promise<unknown>>())
  const viewRef = useRef(view)

  const song = usePlayerStore((state) => state.song)
  const practice = usePlayerStore((state) => state.practice)
  const playing = usePlayerStore((state) => state.playing)
  const selectedStem = usePlayerStore((state) => state.selectedStem)
  const updateSongDetails = usePlayerStore((state) => state.updateSongDetails)
  const unloadSong = usePlayerStore((state) => state.unload)
  const setPlaying = usePlayerStore((state) => state.setPlaying)
  const setCurrentMs = usePlayerStore((state) => state.setCurrentMs)
  const patchPractice = usePlayerStore((state) => state.patchPractice)
  const patchTrack = usePlayerStore((state) => state.patchTrack)
  const setSelectedStem = usePlayerStore((state) => state.setSelectedStem)
  const desktopLyricsVisible = (!audioSession || audioSession.owner === 'practice') && (view === 'practice' || playing)
    && Boolean(song?.lyrics?.cues.length && practice?.desktopLyricsEnabled)
  const lastDesktopLyricsUpdate = useRef({ at: 0, signature: '' })

  useEffect(() => { viewRef.current = view }, [view])

  const tasksQuery = useTaskFeed()
  const runtimeQuery = useQuery({ queryKey: ['runtime'], queryFn: () => window.bandbuddy.runtime.get(), enabled: settingsOpen || tasksOpen || importOpen || songActionsOpen, networkMode: 'always' })
  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => window.bandbuddy.settings.get(),
    networkMode: 'always',
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  })

  const settingsRevision = useRef(0)
  const audioSettingsOptions = {
    queryKey: ['audio-settings'],
    networkMode: 'always' as const,
    queryFn: async () => {
      const revision = settingsRevision.current
      const stored = client.getQueryData<AppSettings>(['settings']) ?? await loadStartupAudioSettings()
      const settings = fixtureMode ? stored : await reconcileStartupAudioSettings(stored, () => !isRecordingLocked())
      if (revision !== settingsRevision.current) return client.getQueryData<AppSettings>(['settings']) ?? settings
      client.setQueryData(['settings'], settings)
      return settings
    },
    staleTime: Infinity
  }
  const audioSettingsQuery = useQuery({ ...audioSettingsOptions, enabled: view === 'practice' || view === 'rehearsal' || view === 'arsenal' })

  const interactiveMeasured = useRef(false)
  useEffect(() => {
    if (view !== 'library' || !songsQuery.isSuccess || interactiveMeasured.current) return
    let secondFrame = 0
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        interactiveMeasured.current = true
        void window.bandbuddy.startup?.interactive?.()
        void window.bandbuddy.environment?.prepare().catch(() => {})
        performance.mark('bandbuddy:library-interactive')
        console.info(`BAND_BUDDY_METRIC ${JSON.stringify({ phase: 'library-interactive', navigationMs: performance.now() })}`)
      })
    })
    return () => { cancelAnimationFrame(firstFrame); cancelAnimationFrame(secondFrame) }
  }, [view, songsQuery.isSuccess])

  useEffect(() => {
    const recordingRevision = recordingStateRevision.current
    void window.bandbuddy.recording.state().then(value => { if (recordingRevision === recordingStateRevision.current) { authoritativeRecordingState.current = value; setRecordingState(value); publishRecordingState('practice', value) } })
    const onRecordingBlocked = (event: Event): void => setToast((event as CustomEvent<string>).detail)
    window.addEventListener('bandbuddy:recording-blocked', onRecordingBlocked)
    const unsubscribe = [
      window.bandbuddy.library.onChanged(() => {
        void client.invalidateQueries({ queryKey: ['songs'] }); void client.invalidateQueries({ queryKey: ['practice-songs'] })
        // Peak generation is asynchronous; refreshing metadata does not replace
        // an unchanged audio source or restart its transport.
        if (!isRecordingLocked()) void refreshCurrentSong().catch(() => undefined)
      }),
      window.bandbuddy.runtime.onChanged((value) => {
        // A delayed startup read must not replace this newer authoritative event.
        void client.cancelQueries({ queryKey: ['runtime'], exact: true })
        client.setQueryData(['runtime'], value)
      }),
      window.bandbuddy.settings.onChanged((value) => {
        settingsRevision.current++
        void client.cancelQueries({ queryKey: ['settings'], exact: true })
        client.setQueryData(['settings'], value)
        if (client.getQueryData(['audio-settings'])) client.setQueryData(['audio-settings'], value)
      }),
      window.bandbuddy.recording.onState((value) => {
        recordingStateRevision.current++
        authoritativeRecordingState.current = value
        if (!(recordingStartPending.current && recordingCancelRequested.current && value.phase === 'idle')) publishRecordingState('practice', value)
        if (recordingStartPending.current && recordingCancelRequested.current && !['idle', 'failed', 'stopping'].includes(value.phase)) void window.bandbuddy.recording.cancel().catch(() => undefined)
        setRecordingState((previous) => Object.keys(value).every((key) => key === 'sourcePositionMs' || previous[key as keyof RecordingState] === value[key as keyof RecordingState]) ? previous : value)
        setCountInRemaining(value.countInRemaining)
        if (['countIn', 'armed', 'recording', 'stopping'].includes(value.phase)) setCurrentMs(value.sourcePositionMs)
        if (value.error && !isCancellationError(value.error)) {
          setToast(toUserErrorMessage(value.error, '录音失败，请检查声卡后重试'))
        }
      }),
      window.bandbuddy.recording.onMeter(setRecordingMeter)
    ]
    return () => { unsubscribe.forEach((stop) => stop()); window.removeEventListener('bandbuddy:recording-blocked', onRecordingBlocked); publishRecordingState('practice', { phase: 'idle' }) }
  }, [client])

  useEffect(() => {
    let subscribed = true
    const unsubscribe = window.bandbuddy.library.onGuitarSplitCompleted((songId) => {
      void (async () => {
        void client.invalidateQueries({ queryKey: ['songs'] })
        void client.invalidateQueries({ queryKey: ['tasks'] })
        const current = usePlayerStore.getState()
        if (current.song?.id !== songId) return
        const updated = await window.bandbuddy.library.get(songId)
        if (!updated || !subscribed) return
        if (await engine.current.updateStemSources(updated) === false) return
        if (!subscribed) return
        const latest = usePlayerStore.getState()
        if (latest.song?.id !== songId) return
        updateSongDetails(updated)
        if (updated.practice.guitarSplitEnabled && latest.practice && !latest.practice.guitarSplitEnabled) {
          patchPractice({
            guitarSplitEnabled: true,
            selectedStem: normalizeSelectedStemForGuitarMode(latest.selectedStem, true) ?? 'acoustic_guitar'
          })
        }
        setGuitarSplitJob((active) => active?.songId === songId ? null : active)
        if (viewRef.current === 'practice') setGuitarSplitReadySongId(songId)
      })().catch(() => {
        if (subscribed) setToast('吉他分轨已完成，但刷新音轨失败；重新进入练习室即可加载')
      })
    })
    return () => { subscribed = false; unsubscribe() }
  }, [client, patchPractice, updateSongDetails])

  useEffect(() => {
    if (!guitarSplitReadySongId) return
    const timer = window.setTimeout(() => setGuitarSplitReadySongId(null), 7_000)
    return () => window.clearTimeout(timer)
  }, [guitarSplitReadySongId])

  useEffect(() => {
    let active = true
    const refresh = async (result: VocalSplitCompleted): Promise<void> => {
      pendingVocalRefresh.current = result
      void client.invalidateQueries({ queryKey: ['songs'] })
      void client.invalidateQueries({ queryKey: ['tasks'] })
      if (isRecordingLocked()) { pendingVocalRefresh.current = result; return }
      const current = usePlayerStore.getState()
      if (current.song?.id !== result.songId) return
      const updated = await window.bandbuddy.library.get(result.songId)
      if (!active || !updated || !VOCAL_SPLIT_STEMS.every(type => updated.stems.some(stem => stem.type === type && stem.refinementId === result.refinementId))) return
      if (isRecordingLocked()) { pendingVocalRefresh.current = result; return }
      if (await engine.current.updateStemSources(updated) === false) return
      if (isRecordingLocked()) { pendingVocalRefresh.current = result; return }
      const latest = usePlayerStore.getState()
      if (!active || latest.song?.id !== result.songId || !latest.practice) return
      // Completion uses the latest unsaved faders, not the queued snapshot.
      const first = !VOCAL_SPLIT_STEMS.every(type => latest.song!.stems.some(stem => stem.type === type))
      updateSongDetails(updated)
      if (first || result.enableVocalSplitOnSuccess) {
        const parent = latest.practice.tracks.find(track => track.stemType === 'vocals')!
        patchPractice({
          ...(result.enableVocalSplitOnSuccess ? { vocalSplitEnabled: true } : {}),
          ...(first ? { tracks: latest.practice.tracks.map(track => (VOCAL_SPLIT_STEMS as readonly string[]).includes(track.stemType) ? { ...parent, stemType: track.stemType } : track) } : {})
        })
      }
      pendingVocalRefresh.current = null
      setToast(result.enableVocalSplitOnSuccess ? '已开启人声分轨，再次点击可恢复完整人声' : '主唱与和声已就绪，点击「人声分轨」即可开启')
    }
    const run = (result: VocalSplitCompleted): void => { void refresh(result).catch(error => setToast(toUserErrorMessage(error, '人声细分已完成，刷新音轨失败；重新进入练习室可加载'))) }
    const stop = window.bandbuddy.library.onVocalSplitCompleted(run)
    if (!globallyRecording && pendingVocalRefresh.current) run(pendingVocalRefresh.current)
    return () => { active = false; stop() }
  }, [client, globallyRecording, patchPractice, updateSongDetails])

  useEffect(() => {
    engine.current.onTime(setCurrentMs)
    engine.current.onLoop?.(() => {
      const { practice, playing } = usePlayerStore.getState()
      if (!practice) return
      const rate = trainer.current.wrap(practice, !playing || isRecordingLocked() || viewRef.current !== 'practice')
      if (rate !== null) patchPractice({ playbackRate: rate })
    })
    engine.current.onOutputChanged?.((pairs, message) => {
      setAvailableOutputChannelPairs(fixtureMode ? 6 : pairs)
      if (message) setToast(message)
    })
    engine.current.onEnded(() => { releaseAudioSession('practice'); setPlaying(false); setCountInRemaining(0); setCurrentMs(0); patchPractice({ positionMs: 0 }) })
    engine.current.onError((error) => {
      if (/SIGNALSMITH|PITCH/i.test(String(error))) {
        patchPractice({ pitchSemitones: 0 })
        setToast('实时升降调初始化失败，已恢复原调；请重试或检查音频组件')
      } else {
        playbackRequestGeneration.current++
        setPlaybackStarting(false)
        engine.current.pause(); releaseAudioSession('practice'); setPlaying(false); setCountInRemaining(0)
        setToast(toUserErrorMessage(error, '音频播放失败，请重试'))
      }
    })
    return () => { engine.current.destroy(); releaseAudioSession('practice') }
  }, [patchPractice, setCurrentMs, setPlaying])

  useEffect(() => {
    if (practice) engine.current.applyPractice(practice)
  }, [practice])

  const pausePractice = (): void => {
    playbackRequestGeneration.current++
    setPlaybackStarting(false)
    engine.current.pause(); releaseAudioSession('practice')
  }
  const playPractice = async (countIn: 0 | 4 | 8 = 0): Promise<boolean> => {
    if (!allowAudioAction()) return false
    const request = ++playbackRequestGeneration.current
    setPlaybackStarting(true)
    const session = claimAudioSession('practice', usePlayerStore.getState().song?.title ?? '歌曲练习', () => {
      pausePractice(); setPlaying(false); setCountInRemaining(0); releaseAudioSession('practice')
    })
    try {
      const current = usePlayerStore.getState()
      trainer.current.start(current.practice, current.currentMs)
      const started = await engine.current.play(countIn, setCountInRemaining)
      if (request !== playbackRequestGeneration.current) return false
      if (!started) releaseAudioSession('practice', session)
      return isAudioSessionCurrent(session) ? started : usePlayerStore.getState().playing
    } catch (error) {
      releaseAudioSession('practice', session)
      if (request !== playbackRequestGeneration.current) return false
      throw error
    }
    finally { if (request === playbackRequestGeneration.current) setPlaybackStarting(false) }
  }

  const saveNow = async (): Promise<void> => {
    const state = usePlayerStore.getState()
    if (!state.practice || !state.song) return
    practicePersistence.schedule({ ...state.practice, positionMs: state.currentMs, updatedAt: new Date().toISOString() })
    await Promise.all([practicePersistence.flush(state.song.id), ...recordingWrites.current.values()])
  }

  const closeWindow = async (): Promise<void> => {
    try {
      await saveNow()
      if (rehearsalSave.current && !await rehearsalSave.current()) {
        setToast('编排单还没保存，请在排练房重试后关闭')
        return
      }
      await window.bandbuddy.window.close()
    } catch { setToast('关闭前保存失败，请重试') }
  }

  useEffect(() => {
    if (!practice) return
    practicePersistence.schedule({ ...practice, positionMs: usePlayerStore.getState().currentMs, updatedAt: new Date().toISOString() })
  }, [practice, practicePersistence])

  useEffect(() => { setEqOpen(false) }, [song?.id, view, globallyRecording])

  useEffect(() => () => { void practicePersistence.flushAll().catch(() => undefined) }, [practicePersistence])

  useEffect(() => {
    if (!playing || fixtureMode) return
    const timer = setInterval(() => void saveNow().catch(() => undefined), 5000)
    return () => clearInterval(timer)
  }, [playing])

  useEffect(() => window.bandbuddy.window.onHidden(() => void saveNow().catch(() => undefined)), [])

  useEffect(() => {
    if (audioSession?.owner === 'rehearsal' || (!audioSession && view === 'rehearsal')) return
    void window.bandbuddy.desktopLyrics.setVisible(desktopLyricsVisible).catch(() => {
      if (!desktopLyricsVisible) return
      patchPractice({ desktopLyricsEnabled: false })
      setToast('无法打开桌面歌词，请重启应用后重试')
    })
  }, [desktopLyricsVisible, patchPractice, view, audioSession?.owner])

  useEffect(() => () => {
    void window.bandbuddy.desktopLyrics.setVisible(false)
  }, [])

  useEffect(() => {
    if (!desktopLyricsVisible || !song?.lyrics) return
    const lyrics = song.lyrics
    const update = (): void => {
      const { currentMs, playing } = usePlayerStore.getState()
      const frame = lyricFrameAt(lyrics.cues, currentMs)
      const currentLines = (frame.current?.lines ?? [
        song.artist ? `${song.title} · ${song.artist}` : song.title
      ]).slice(0, 4).map((line) => line.slice(0, 1000))
      const nextLines = (frame.next?.lines ?? []).slice(0, 4).map((line) => line.slice(0, 1000))
      const signature = `${song.id}\n${playing}\n${currentLines.join('\n')}\n${nextLines.join('\n')}`
      const now = performance.now()
      if (signature === lastDesktopLyricsUpdate.current.signature && now - lastDesktopLyricsUpdate.current.at < 80) return
      lastDesktopLyricsUpdate.current = { at: now, signature }
      const payload: DesktopLyricsPayload = {
        title: song.title,
        artist: song.artist,
        currentLines,
        nextLines,
        cueId: `${song.id}:${frame.current?.timeMs ?? -1}`,
        wordLines: lyricWordFrame(frame.current, currentMs),
        progress: frame.progress,
        playing
      }
      window.bandbuddy.desktopLyrics.update(payload)
    }
    update()
    return usePlayerStore.subscribe(update)
  }, [desktopLyricsVisible, song])

  useEffect(() => {
    const active = !['idle', 'failed'].includes(recordingState.phase)
    if (active) {
      if (!recordingWasActive.current) recordingCompletion.current = null
      recordingWasActive.current = true
      if (!recordingCompletion.current && recordingState.recordingTrackId) {
        const trackId = recordingState.recordingTrackId
        recordingCompletion.current = { trackId, previousTakeId: usePlayerStore.getState().song?.recordingTracks.find(t => t.id === trackId)?.activeTakeId ?? null }
      }
    }
    else if (recordingWasActive.current) {
      recordingWasActive.current = false
      const completed = recordingCompletion.current
      const current = usePlayerStore.getState().song
      if (current && !fixtureMode) {
        void refreshCurrentSong(completed).catch(error => setToast(toUserErrorMessage(error, '录音轨加载失败，请重试')))
      }
    }
  }, [recordingState.phase, recordingState.recordingTrackId])

  const { openSong, replaceCurrentSong, loading: songLoading, invalidate: cancelSongLoad } = useSongLoading({
    engine: audioEngine,
    save: saveNow,
    settings: () => client.fetchQuery(audioSettingsOptions),
    pause: () => { pausePractice(); setCountInRemaining(0) },
    play: playPractice,
    onLoaded: openRoom => {
      setAvailableOutputChannelPairs(fixtureMode ? 6 : audioEngine.availableOutputChannelPairs)
      if (openRoom) setView('practice')
    },
    onTasks: () => setTasksOpen(true),
    onError: setToast
  })

  const togglePlayback = async (): Promise<void> => {
    if (!allowAudioAction()) return
    if (!song || songLoading) return
    if (playing || countInRemaining > 0 || playbackStarting) {
      pausePractice()
      setCountInRemaining(0)
      setPlaying(false)
      patchPractice({ positionMs: usePlayerStore.getState().currentMs })
      await saveNow().catch(() => setToast('保存练习进度失败，暂停位置仍保留在本次练习中'))
    }
    else {
      try {
        const countIn = practice?.countInBeats ?? 0
        if (countIn > 0) setCountInRemaining(countIn)
        const pending = playPractice(countIn)
        const request = playbackRequestGeneration.current
        const started = await pending
        if (request === playbackRequestGeneration.current) setPlaying(started)
      } catch {
        setCountInRemaining(0)
        setPlaying(false)
        setToast('播放失败，请检查音频文件或输出设备')
      }
    }
  }

  const seek = (milliseconds: number): void => {
    if (!allowAudioAction()) return
    if (!song || !['idle', 'failed'].includes(recordingState.phase)) return
    const position = clamp(milliseconds, 0, song.durationMs)
    trainer.current.start(usePlayerStore.getState().practice, position)
    engine.current.seek(position)
    setCurrentMs(position)
    patchPractice({ positionMs: position })
  }

  const playFrom = async (milliseconds: number): Promise<void> => {
    const state = usePlayerStore.getState()
    if (!state.song || !state.practice || !['idle', 'failed'].includes(recordingState.phase)) return
    pausePractice()
    setCountInRemaining(0)
    setPlaying(false)
    seek(milliseconds)
    // Apply a newly completed A-B range before restarting; the React effect
    // may not have committed yet when this handler is invoked.
    engine.current.applyPractice(usePlayerStore.getState().practice!)
    try {
      const started = await playPractice()
      if (started && usePlayerStore.getState().song?.id === state.song.id) setPlaying(true)
    } catch {
      setToast('播放失败，请检查音频文件或输出设备')
    }
  }

  const restartPlayback = (): void => {
    if (!allowAudioAction()) return
    const state = usePlayerStore.getState()
    if (state.practice) void playFrom(restartPositionMs(state.practice))
  }

  const cycleLoop = (): void => {
    if (!allowAudioAction()) return
    const state = usePlayerStore.getState()
    if (!state.song || !state.practice || !['idle', 'failed'].includes(recordingState.phase)) return
    const next = nextLoopState(state.practice, state.currentMs, state.song.durationMs)
    if (!next) {
      setToast(state.practice.loopStartMs === null
        ? 'A 点需在歌曲结束前，请先向前调整播放位置'
        : 'B 点需要晚于 A 点至少 0.1 秒；可继续播放或拖动进度，Esc 清除')
      return
    }
    patchPractice(next)
    if (next.loopEnabled) void playFrom(next.loopStartMs!)
  }

  const rewindRecording = (take: RecordingTake): void => {
    if (auditionedTake.current === take.id || usePlayerStore.getState().song?.id !== take.songId || isRecordingLocked()) return
    auditionedTake.current = take.id
    setRevealTakeId(take.id)
    const track = usePlayerStore.getState().song?.recordingTracks.find(t => t.id === take.recordingTrackId)
    if (track && take.name) setToast(['录音已保存', track.name, take.name, formatTime(take.startPositionMs)].join(' · '))
    engine.current.seek(take.startPositionMs)
    setCurrentMs(take.startPositionMs)
    patchPractice({ positionMs: take.startPositionMs })
  }

  const refreshCurrentSong = async (completed: { trackId: string; previousTakeId: string | null } | null = recordingCompletion.current): Promise<void> => {
    const current = usePlayerStore.getState().song
    if (!current || fixtureMode || recordingWrites.current.size) return
    const revision = ++songRefreshRevision.current
    const updated = await window.bandbuddy.library.get(current.id)
    // A snapshot can contain only some of a burst of mixer edits. The final
    // outstanding write will refresh once all optimistic edits are committed.
    if (recordingWrites.current.size) return
    if (updated && revision === songRefreshRevision.current && usePlayerStore.getState().song?.id === updated.id && !isRecordingLocked()) {
      const changed = updated.stems.length !== current.stems.length || updated.stems.some(stem =>
        current.stems.find(previous => previous.type === stem.type)?.mediaUrl !== stem.mediaUrl)
      if (changed) {
        if (await engine.current.updateStemSources(updated) === false) return
        if (revision !== songRefreshRevision.current || usePlayerStore.getState().song?.id !== updated.id || isRecordingLocked()) return
      }
      // The take is already committed. Waveforms/selection must not depend on
      // device reopening or an optional wet-preview render succeeding.
      updateSongDetails(updated)
      const finishedTakeId = completed ? updated.recordingTracks.find(t => t.id === completed.trackId)?.activeTakeId : null
      const finishedTake = finishedTakeId && finishedTakeId !== completed?.previousTakeId ? updated.recordingTakes.find(t => t.id === finishedTakeId) : null
      if (finishedTake) rewindRecording(finishedTake)
      if (recordingCompletion.current === completed) recordingCompletion.current = null
      const currentState = usePlayerStore.getState()
      if (currentState.practice) engine.current.applyPractice({ ...currentState.practice, positionMs: currentState.currentMs })
      await engine.current.updateRecordingSources(updated)
    }
  }

  const startRecording = async (recordingTrackId: string): Promise<void> => {
    const state = usePlayerStore.getState()
    if (!state.song || !state.practice || fixtureMode || !allowAudioAction()) return
    const generation = ++recordingStartGeneration.current
    recordingStateRevision.current++
    recordingOperation.current = generation
    recordingStartPending.current = true
    nativeRecordingRequested.current = false
    recordingCancelRequested.current = false
    publishRecordingState('practice', { phase: 'starting', message: '正在准备录音…' })
    setRecordingState(previous => ({ ...previous, phase: 'preparing', songId: state.song!.id, recordingTrackId, sourcePositionMs: state.currentMs, message: '正在准备录音…', error: null }))
    pauseAudioSession()
    pausePractice()
    setPlaying(false)
    setCountInRemaining(0)
    setRecordingMeter({ peak: [0, 0], rms: [0, 0], clipped: false, sourcePositionMs: state.currentMs, recording: false })
    try {
      await saveNow()
      if (generation !== recordingStartGeneration.current) return
      // Finish the native pause/device release before the recording host opens it.
      if (window.bandbuddy.nativeAudio && await window.bandbuddy.nativeAudio.enabled()) await window.bandbuddy.nativeAudio.pause()
      if (generation !== recordingStartGeneration.current) return
      nativeRecordingRequested.current = true
      await window.bandbuddy.recording.start({
        songId: state.song.id,
        recordingTrackId,
        positionMs: state.currentMs,
        practice: state.practice
      })
      // A stop can race the start acknowledgement. Only explicit discard is
      // allowed to cancel capture. A late response never owns a newer session.
      if (recordingOperation.current === generation && recordingCancelRequested.current) await window.bandbuddy.recording.cancel()
    } catch (error) {
      if (generation === recordingStartGeneration.current) {
        publishRecordingState('practice', { phase: 'failed' })
        setRecordingState(previous => ({ ...previous, phase: 'failed' }))
      }
      if (generation === recordingStartGeneration.current && !isCancellationError(error)) setToast(toUserErrorMessage(error, '录音失败，请检查声卡后重试'))
    } finally {
      if (recordingOperation.current !== generation) return
      recordingOperation.current = null
      recordingStartPending.current = false
      nativeRecordingRequested.current = false
      if (recordingCancelRequested.current) {
        const latest = await window.bandbuddy.recording.state().catch(() => authoritativeRecordingState.current)
        if (latest) { publishRecordingState('practice', latest); setRecordingState(latest) }
        else publishRecordingState('practice', { phase: 'idle' })
      }
    }
  }

  const stopRecording = async (): Promise<void> => {
    if (fixtureMode || getRecordingSession()?.owner !== 'practice') return
    recordingStateRevision.current++
    const generation = ++recordingStartGeneration.current
    let completed: RecordingTake | null = null
    try {
      completed = await window.bandbuddy.recording.stop()
    } catch (error) {
      setToast(toUserErrorMessage(error, '停止录音失败，请重试'))
    } finally {
      // The RPC result is also a completion boundary. A missed idle event must
      // not leave the local phase and global recording guard stuck forever.
      const revision = recordingStateRevision.current
      const latest = await window.bandbuddy.recording.state().catch(() => null)
      if (latest && generation === recordingStartGeneration.current && revision === recordingStateRevision.current) {
        authoritativeRecordingState.current = latest
        publishRecordingState('practice', latest)
        setRecordingState(latest)
      }
    }
    if (completed && generation === recordingStartGeneration.current && !isRecordingLocked()) {
      // The stop response is authoritative even when the renderer batched
      // recording -> idle or a library refresh is still waiting for audio.
      const take = completed
      const current = usePlayerStore.getState().song
      if (!current || current.id !== take.songId) return
      const track = current.recordingTracks.find(t => t.id === take.recordingTrackId)
      if (track && !current.recordingTakes.some(t => t.id === take.id)) {
        updateSongDetails({
          ...current, recordingTakes: [take, ...current.recordingTakes],
          recordingTracks: current.recordingTracks.map(t => t === track ? { ...t, activeTakeId: take.id } : t)
        })
        void refreshCurrentSong().catch(error => setToast(toUserErrorMessage(error, '录音已保存，回放准备失败')))
      }
      rewindRecording(take)
    }
  }

  const cancelRecording = async (): Promise<void> => {
    if (fixtureMode || getRecordingSession()?.owner !== 'practice') return
    recordingStateRevision.current++
    recordingStartGeneration.current++
    recordingCancelRequested.current = recordingStartPending.current
    if (recordingStartPending.current && !nativeRecordingRequested.current) {
      recordingOperation.current = null
      recordingStartPending.current = false
      const latest = authoritativeRecordingState.current ?? { ...recordingState, phase: 'idle' as const }
      publishRecordingState('practice', latest)
      setRecordingState(latest)
      return
    }
    await window.bandbuddy.recording.cancel()
    const latest = await window.bandbuddy.recording.state()
    publishRecordingState('practice', recordingStartPending.current ? { phase: 'starting', message: '正在取消录音准备…' } : latest)
    setRecordingState(latest)
    setRecordingMeter({ peak: [0, 0], rms: [0, 0], clipped: false, sourcePositionMs: usePlayerStore.getState().currentMs, recording: false })
  }

  const recordingControls = useRef({ stop: stopRecording, cancel: cancelRecording })
  recordingControls.current = { stop: stopRecording, cancel: cancelRecording }
  useEffect(() => registerRecordingControls('practice', { stop: () => recordingControls.current.stop(), cancel: () => recordingControls.current.cancel() }), [])

  const createRecordingTrack = async (): Promise<void> => {
    if (!allowAudioAction()) return
    if (!song || fixtureMode) return
    try {
      await window.bandbuddy.recording.createTrack(song.id)
      await refreshCurrentSong()
    } catch (error) {
      setToast(toUserErrorMessage(error, '无法创建录音轨，请重试'))
    }
  }

  const selectTake = async (recordingTrackId: string, takeId: string | null): Promise<void> => {
    if (!allowAudioAction()) return
    if (fixtureMode) return
    await window.bandbuddy.recording.selectTake({ recordingTrackId, takeId })
    await refreshCurrentSong()
  }

  const updateTake = async (takeId: string, patch: { name?: string; alignmentOffsetMs?: number }): Promise<void> => {
    if (!allowAudioAction()) return
    if (fixtureMode) return
    await window.bandbuddy.recording.updateTake({ takeId, ...patch })
    await refreshCurrentSong()
  }

  const deleteTake = async (takeId: string): Promise<void> => {
    if (!allowAudioAction()) return
    if (fixtureMode || !await confirmAction({ title: '删除 Take', message: '确定删除这个 Take？此操作无法撤销。', destructive: true })) return
    try {
      engine.current.pause(); engine.current.releaseRecordingTake(takeId)
      await window.bandbuddy.recording.deleteTake(takeId)
    } catch (error) { setToast(toUserErrorMessage(error, '删除 Take 失败')) }
    finally { await refreshCurrentSong() }
  }

  const updateRecordingTrack = async (
    recordingTrackId: string,
    patch: Partial<Pick<RecordingTrackState, 'name' | 'gainDb' | 'muted' | 'solo'>>
  ): Promise<void> => {
    if (!allowAudioAction() || fixtureMode) return
    const current = usePlayerStore.getState().song
    if (!current) return
    ++songRefreshRevision.current
    const listen = usePlayerStore.getState().practice?.listen
    if (listen && listen !== 'mix') patchPractice({ listen: 'mix' })
    const updated = { ...current, recordingTracks: current.recordingTracks.map(track => track.id === recordingTrackId ? { ...track, ...patch } : track) }
    updateSongDetails(updated)
    engine.current.updateRecordingMix(updated)
    // Persist ordered edits without making gain/M/S wait behind a wet render.
    const write = (recordingWrites.current.get(recordingTrackId) ?? Promise.resolve()).catch(() => undefined)
      .then(() => window.bandbuddy.recording.updateTrack({ recordingTrackId, patch }))
    recordingWrites.current.set(recordingTrackId, write)
    try {
      await write
    } catch (error) {
      setToast(toUserErrorMessage(error, '录音轨设置保存失败，请重试'))
    } finally {
      if (recordingWrites.current.get(recordingTrackId) === write) {
        recordingWrites.current.delete(recordingTrackId)
        if (!recordingWrites.current.size) void refreshCurrentSong().catch(error => setToast(toUserErrorMessage(error, '录音回放准备失败，请重试')))
      }
    }
  }

  const importLyrics = async (): Promise<void> => {
    const selected = actionSong
    if (!selected) return
    try {
      const updated = await window.bandbuddy.library.importLyrics(selected.id)
      if (!updated) return
      updateSongDetails(updated)
      void client.invalidateQueries({ queryKey: ['songs'] })
      setToast(`已导入 ${updated.lyrics?.fileName ?? '歌词'} · ${updated.lyrics?.cues.length ?? 0} 句`)
    } catch (error) {
      setToast(toUserErrorMessage(error, '歌词导入失败，请检查歌词文件后重试'))
    }
  }

  const setGuitarSplitMode = async (enabled: boolean): Promise<void> => {
    if (!allowAudioAction()) return
    const state = usePlayerStore.getState()
    if (!state.song || !state.practice) return
    const nextSelected = normalizeSelectedStemForGuitarMode(state.selectedStem, enabled) ?? 'vocals'
    if (!enabled || GUITAR_SPLIT_STEMS.every((type) => state.song!.stems.some((stem) => stem.type === type))) {
      patchPractice({ guitarSplitEnabled: enabled, selectedStem: nextSelected })
      setSelectedStem(nextSelected)
      return
    }
    if (!state.song.sourceFormat || state.song.sourceFormat === 'existing-stems') {
      setToast('这首歌没有原始音频，无法生成吉他细分轨；现有音轨仍可继续播放和导出')
      return
    }
    if (!await confirmAction({ title: '生成吉他细分轨', message: '这首歌需要重新分轨才能生成木吉他、主音吉他和节奏吉他。完成前会继续使用当前分轨，是否继续？' })) return
    try {
      await saveNow()
      if (fixtureMode) {
        patchPractice({ guitarSplitEnabled: true, selectedStem: nextSelected })
        setSelectedStem(nextSelected)
        return
      }
      const jobId = await window.bandbuddy.library.requestGuitarSplit(state.song.id)
      if (!jobId) {
        const updated = await window.bandbuddy.library.get(state.song.id)
        if (updated) await replaceCurrentSong(updated, false)
        return
      }
      setGuitarSplitJob({ songId: state.song.id, jobId })
      updateSongDetails({ ...state.song, guitarSplitStatus: 'pending' })
      setTasksOpen(true)
      setToast('正在生成吉他细分轨；完成后会自动通知')
    } catch (error) {
      setToast(toUserErrorMessage(error, '无法开始吉他分轨，请重试'))
    }
  }

  const setVocalSplitMode = async (enabled: boolean): Promise<void> => {
    if (!allowAudioAction()) return
    const state = usePlayerStore.getState()
    if (!state.song || !state.practice || state.song.sourceFormat === 'existing-stems' || vocalSplitRequestSongId === state.song.id) return
    if (!enabled || VOCAL_SPLIT_STEMS.every(type => state.song!.stems.some(stem => stem.type === type))) {
      patchPractice({ vocalSplitEnabled: enabled })
      return
    }
    setVocalSplitRequestSongId(state.song.id)
    try {
      await saveNow()
      if (isRecordingLocked()) return
      const jobId = await window.bandbuddy.library.requestVocalSplit(state.song.id)
      // Replace a previous failure before marking this retry as pending.
      await client.invalidateQueries({ queryKey: ['tasks'] })
      const latest = usePlayerStore.getState()
      if (latest.song?.id !== state.song.id) return
      if (jobId) {
        if (VOCAL_SPLIT_STEMS.every(type => latest.song!.stems.some(stem => stem.type === type))) return
        updateSongDetails({ ...latest.song, vocalSplitStatus: 'pending' })
        setToast('正在生成主唱与和声，完成后自动开启人声分轨')
      } else {
        const updated = await window.bandbuddy.library.get(state.song.id)
        if (!updated || usePlayerStore.getState().song?.id !== state.song.id) return
        if (!VOCAL_SPLIT_STEMS.every(type => updated.stems.some(stem => stem.type === type))) throw new Error('VOCAL_SPLIT_NOT_READY')
        if (await engine.current.updateStemSources(updated) === false) return
        const current = usePlayerStore.getState()
        if (current.song?.id !== state.song.id || !current.practice) return
        const first = !VOCAL_SPLIT_STEMS.every(type => current.song!.stems.some(stem => stem.type === type))
        const parent = current.practice.tracks.find(track => track.stemType === 'vocals')!
        updateSongDetails(updated)
        if (!isRecordingLocked()) patchPractice({
          vocalSplitEnabled: true,
          ...(first ? { tracks: current.practice.tracks.map(track => (VOCAL_SPLIT_STEMS as readonly string[]).includes(track.stemType) ? { ...parent, stemType: track.stemType } : track) } : {})
        })
      }
    } catch (error) { setToast(toUserErrorMessage(error, '无法开始人声分轨，请重试')) }
    finally { setVocalSplitRequestSongId(active => active === state.song!.id ? null : active) }
  }

  const vocalAction = (action: 'removeLead' | 'soloBacking'): void => {
    if (!allowAudioAction()) return
    const { song, practice } = usePlayerStore.getState()
    if (!song || !practice || !VOCAL_SPLIT_STEMS.every(type => song.stems.some(stem => stem.type === type))) return
    const solo = action === 'soloBacking'
    const selectedStem = solo ? 'backing_vocals' : 'lead_vocals'
    const changes = shortcutMix(song, { ...practice, vocalSplitEnabled: true }, selectedStem, solo ? 'listen' : 'backing')
    if (!changes) return
    // Apply the entire choice before queuing writes, so a slow earlier action
    // cannot overwrite a later listen/undo after the recording IPC returns.
    patchPractice({ ...changes.practice, vocalSplitEnabled: true, selectedStem })
    for (const { id, patch } of changes.recordings) void updateRecordingTrack(id, patch)
  }

  useEffect(() => {
    if (!song || song.vocalSplitStatus !== 'pending') return
    const job = tasksQuery.data?.find(item => item.songId === song.id && item.type === 'vocalSplit')
    if (job && ['failed', 'cancelled', 'interrupted'].includes(job.status)) updateSongDetails({ ...song, vocalSplitStatus: 'failed' })
  }, [tasksQuery.data, song, updateSongDetails])

  useEffect(() => {
    if (!guitarSplitJob) return
    const job = tasksQuery.data?.find((candidate) => candidate.id === guitarSplitJob.jobId)
    if (!job) return
    if (job.status === 'completed') {
      setGuitarSplitJob(null)
    } else if (['failed', 'cancelled', 'interrupted'].includes(job.status)) {
      setGuitarSplitJob(null)
      const current = usePlayerStore.getState().song
      if (current?.id === guitarSplitJob.songId) updateSongDetails({ ...current, guitarSplitStatus: 'failed' })
      setToast(job.status === 'cancelled' ? '吉他分轨已取消，继续使用原吉他轨' : '吉他分轨未完成，已保留原吉他轨')
    }
  }, [guitarSplitJob, tasksQuery.data, updateSongDetails])

  const deleteSong = async (deleting: SongSummary): Promise<void> => {
    if (!allowAudioAction()) return
    cancelSongLoad()
    if (usePlayerStore.getState().song?.id === deleting.id) {
      pausePractice()
      setPlaying(false)
      setCountInRemaining(0)
      try { await saveNow() } catch { setToast('练习进度未保存，请重试后再删除'); return }
      if (isRecordingLocked()) return
    }
    try {
      await window.bandbuddy.library.delete(deleting.id)
      practicePersistence.discard(deleting.id)
      if (usePlayerStore.getState().song?.id === deleting.id) {
        engine.current.unload()
        unloadSong()
        setView('library')
      }
      setActionSong(null)
      void client.invalidateQueries({ queryKey: ['songs'] })
    } catch (error) {
      setToast(toUserErrorMessage(error, '删除失败，请重试'))
    }
  }

  const editSongMetadata = async (): Promise<void> => {
    const selected = actionSong
    if (!selected) return
    try {
      const detail = await window.bandbuddy.library.get(selected.id)
      if (!detail) { setToast('歌曲不存在或已被删除'); return }
      setMetadataSong(detail)
      setMetadataOpen(true)
    } catch (error) {
      setToast(toUserErrorMessage(error, '无法读取歌曲信息，请重试'))
    }
  }

  useKeyboardShortcuts({ song, practice, selectedStem, seek, togglePlayback, restartPlayback, cycleLoop, patchPractice, patchTrack, setSelectedStem, enabled: (view === 'library' || view === 'practice') && !globallyRecording && !songLoading })

  const tasks = tasksQuery.data ?? []
  const activeTaskCount = tasks.filter((job) => !['completed', 'cancelled', 'failed', 'interrupted'].includes(job.status)).length
  const runtime = runtimeQuery.data
  const settings = settingsQuery.data
  const songs = songsQuery.data?.items ?? []
  const currentGuitarSplitTask = song
    ? tasks.find((job) => job.songId === song.id && job.type === 'guitarSplit')
    : undefined
  const guitarSplitPending = Boolean(song && song.guitarSplitStatus !== 'ready' && (
    guitarSplitJob?.songId === song.id
    || (currentGuitarSplitTask
      ? !['completed', 'cancelled', 'failed', 'interrupted'].includes(currentGuitarSplitTask.status)
      : song.guitarSplitStatus === 'pending')
  ))
  const vocalSplitPending = Boolean(song && (vocalSplitRequestSongId === song.id || song.vocalSplitStatus === 'pending'))
  const rehearsalInitialId = activeRehearsalId ?? rehearsalReturn?.rehearsalId ?? null
  const restoreRehearsalContext = Boolean(
    rehearsalReturn && rehearsalReturn.rehearsalId === rehearsalInitialId
  )

  const changeView = async (next: Room): Promise<void> => {
    if (next === view || songLoading) return
    cancelSongLoad()
    try {
      if (realtimeMounted && next !== 'arsenal' && next !== 'realtime') await window.bandbuddy.realtimeSeparation.stop()
      if (next === 'realtime' && !realtimeMounted && !isRecordingLocked()) {
        pauseAudioSession()
        pausePractice()
        setPlaying(false)
        setCountInRemaining(0)
        await window.bandbuddy.nativeAudio?.pause()
      }
      void saveNow().catch(() => undefined)
      if (next !== 'rehearsal') setRehearsalReturn(null)
      setRealtimeInArsenal(next === 'arsenal' && view === 'realtime')
      setView(next)
    } catch (error) { setToast(error instanceof Error ? error.message : String(error)) }
  }

  const returnFromPractice = async (): Promise<void> => {
    try { await saveNow() } catch { setToast('保存练习进度失败，请重试后返回'); return }
    cancelSongLoad()
    if (rehearsalReturn) {
      setActiveRehearsalId(rehearsalReturn.rehearsalId)
      setView('rehearsal')
    } else {
      setView('library')
    }
  }

  return <div className="app-shell">
    <GlobalMonitor visible={view !== 'arsenal' && view !== 'realtime'} onOpen={() => void changeView('arsenal')} />
    <Header
      onClose={() => void closeWindow()}
      view={view}
      recording={globallyRecording}
      locked={songLoading}
      onView={(next) => void changeView(next)}
      taskCount={activeTaskCount}
      onTasks={() => setTasksOpen(true)}
      onSettings={() => globallyRecording ? setAppearanceOpen(true) : setSettingsOpen(true)}
    />
    <EnvironmentStatus compact start onNotify={setToast} />
    <Suspense fallback={<main className="page"><p role="status">正在打开…</p></main>}>
    {realtimeMounted && <RealtimeSeparation recording={globallyRecording} runtimeReady={runtime?.status === 'ready'} onToast={setToast}
      background={view === 'arsenal'} />}
    {songLoading ? <main className="page" role="status">正在载入音轨…</main> : (view === 'practice' || view === 'arsenal') && audioSettingsQuery.isPending ? <main className="page" role="status"><p>正在检测音频设备…</p></main> : view === 'arsenal' ? <ArsenalPage onToast={setToast} /> : view === 'library' ? <LibraryPage
      songs={songs} loading={songsQuery.isLoading} recentSongs={recentQuery.data?.items ?? []} recentTotal={recentQuery.data?.total ?? 0} total={songsQuery.data?.total ?? 0} {...controls} error={songsQuery.error ? toUserErrorMessage(songsQuery.error, '无法读取曲库，请重试') : undefined} onRetry={() => void songsQuery.refetch()}
      onImport={() => setImportOpen(true)}
      onDropFiles={files => { setDroppedFiles(files); setImportOpen(true) }}
      onOpen={(selected) => {
        if (selected.status !== 'ready') { setTasksOpen(true); return }
        setRehearsalReturn(null)
        void openSong(selected)
      }}
      onPlay={(selected) => { setRehearsalReturn(null); void openSong(selected, true) }}
      onFavorite={(selected) => void window.bandbuddy.library.update({ id: selected.id, patch: { favorite: !selected.favorite } }).catch(error => setToast(toUserErrorMessage(error, '收藏状态更新失败，请重试')))}
      onMenu={(selected) => { setActionSong(selected); setSongActionsOpen(true) }}
    /> : view === 'practice' ? (song && practice ? <PracticeRoom
      song={song} practice={practice} playing={playing} selectedStem={selectedStem}
      availableOutputChannelPairs={availableOutputChannelPairs}
      outputLatencyMs={engine.current.outputLatencySeconds * 1000}
      onTogglePlayback={() => void togglePlayback()} onRestart={restartPlayback} onCycleLoop={cycleLoop}
      recordingState={recordingState} locked={globallyRecording}
      revealTakeId={revealTakeId} onTakeRevealed={() => setRevealTakeId(null)}
      onVocalAction={vocalAction} vocalSplitStatus={tasksQuery.data?.find(job => job.songId === song.id && job.type === 'vocalSplit' && !['completed', 'failed', 'cancelled', 'interrupted'].includes(job.status))?.phase}
      onVocalSplit={enabled => void setVocalSplitMode(enabled)} vocalSplitPending={vocalSplitPending}
      guitarSplitPending={fixtureGuitarPreview === 'pending' || guitarSplitPending}
      guitarSplitReady={(fixtureGuitarPreview === 'ready' && !fixtureGuitarReadyDismissed) || guitarSplitReadySongId === song.id}
      onDismissGuitarSplitReady={() => { setFixtureGuitarReadyDismissed(true); setGuitarSplitReadySongId(null) }}
      backLabel={rehearsalReturn ? '返回排练房' : '返回曲库'}
      onBack={() => void returnFromPractice()} onSeek={seek} onPatch={patch => {
        if (Object.keys(patch).every(key => key === 'zoom' || key === 'scroll') || allowAudioAction()) patchPractice(patch)
      }} onGuitarSplit={(enabled) => void setGuitarSplitMode(enabled)} onTrack={(stem, patch) => { if (allowAudioAction()) patchTrack(stem, patch) }}
      onSelected={setSelectedStem} onExport={() => setExportOpen(true)} onAddRecordingTrack={() => void createRecordingTrack()} onEdit={() => { setMetadataSong(song); setMetadataOpen(true) }}
      onMore={() => { setActionSong(song); setSongActionsOpen(true) }}
      onRecord={(recordingTrackId) => void startRecording(recordingTrackId)} onStopRecording={() => void stopRecording()} onCancelRecording={() => void cancelRecording()}
      onSelectTake={(recordingTrackId, takeId) => void selectTake(recordingTrackId, takeId)} onUpdateTake={(takeId, patch) => void updateTake(takeId, patch)}
      onDeleteRecordingTrack={async trackId => {
        if (!allowAudioAction() || fixtureMode) return
        if (!await confirmAction({ title: '删除录音轨', message: '该轨和所有 Take 将被删除。', destructive: true })) return
        try {
          engine.current.pause()
          for (const take of usePlayerStore.getState().song?.recordingTakes ?? []) {
            if (take.recordingTrackId === trackId) engine.current.releaseRecordingTake(take.id)
          }
          await window.bandbuddy.recording.deleteTrack(trackId)
        }
        catch (error) { setToast(toUserErrorMessage(error, '删除录音轨失败')) }
        finally { await refreshCurrentSong() }
      }}
      onEffectsChanged={() => void refreshCurrentSong().catch(error => setToast(toUserErrorMessage(error, '录音音色加载失败，请重试')))}
      onDeleteTake={(takeId) => void deleteTake(takeId)} onRecordingTrack={(recordingTrackId, patch) => void updateRecordingTrack(recordingTrackId, patch)}
      onUseTakePractice={(rate, pitchSemitones) => patchPractice({ playbackRate: rate, pitchSemitones })}
    /> : <NoSongPractice onLibrary={() => setView('library')} onImport={() => setImportOpen(true)} />) : null}
    {(rehearsalVisited || view === 'rehearsal') && <div className="kept-audio-page" style={{ display: view === 'rehearsal' ? 'contents' : 'none' }} aria-hidden={view !== 'rehearsal'} inert={view !== 'rehearsal'}><RehearsalRoom active={view === 'rehearsal'}
      saveRef={rehearsalSave}
      settings={settings}
      initialRehearsalId={rehearsalInitialId}
      initialItemId={restoreRehearsalContext ? rehearsalReturn?.itemId : null}
      initialScrollTop={restoreRehearsalContext ? rehearsalReturn?.scrollTop : 0}
      onActiveChange={setActiveRehearsalId}
      onOpenSongSettings={({ rehearsalId, itemId, songId, scrollTop }) => {
        setRehearsalReturn({ rehearsalId, itemId, scrollTop })
        void openSong(songId)
      }}
      onRecordingLockChange={setRehearsalRecordingLocked}
      onToast={setToast}
    /></div>}
    </Suspense>
    {song && (view === 'library' || view === 'practice') && !songLoading && <PlayerBar preparing={playbackStarting} eqOpen={eqOpen} onOpenEq={() => setEqOpen(true)} outputLatencyMs={engine.current.outputLatencySeconds * 1000} recordingActive={recordingState.phase === 'recording'} songs={practiceSongsQuery.data} onQueueOpenChange={setQueueOpen} queueLoading={practiceSongsQuery.isFetching && !practiceSongsQuery.data} queueError={practiceSongsQuery.error ? '读取歌曲列表失败，请重新打开列表' : undefined} onSelectSong={(songId) => void openSong(songId)} practiceMode={view === 'practice'} countInRemaining={countInRemaining} locked={globallyRecording} onToggle={() => void togglePlayback()} onSeek={seek} onRestart={restartPlayback} onCycleLoop={cycleLoop} onPractice={() => {
      if (!song) return
      setRehearsalReturn(null)
      setView('practice')
    }} />}

    <Suspense fallback={null}>{eqOpen && view === 'practice' && song && practice && <EqWindow key={song.id} engine={audioEngine} persistence={practicePersistence} locked={globallyRecording} onCommit={saveNow} onClose={() => {
      setEqOpen(false)
      void saveNow().catch(() => setToast('EQ 保存失败，参数已保留；重新打开 EQ 可重试'))
    }} />}</Suspense>

    <BackgroundRecording view={view} onReturn={owner => void changeView(owner)} />
    <BackgroundTransport view={view} onReturn={owner => void changeView(owner)} />
    <Suspense fallback={null}>
    {importOpen && <ImportDialog nativeSix={runtime?.nativeSix} open={importOpen} droppedFiles={droppedFiles} onOpenChange={open => { setImportOpen(open); if (!open) setDroppedFiles(undefined) }} onImported={() => { setTasksOpen(true); void client.invalidateQueries({ queryKey: ['songs'] }) }} onOpenDuplicate={(songId) => void openSong(songId)} onNeedsRuntime={() => void runtimeQuery.refetch()} />}
    {tasksOpen && <TasksDrawer onOpenChange={setTasksOpen} onOpenSettings={() => {
      setTasksOpen(false)
      setEnvironmentSettingsCategory('separation')
      setSettingsOpen(true)
    }} />}
    {appearanceOpen && <AppearanceDialog open={appearanceOpen} onOpenChange={setAppearanceOpen} />}
    {settingsOpen && (!runtime || !settings) && <SettingsLoading
      failed={(!runtime && runtimeQuery.isError) || (!settings && settingsQuery.isError)}
      onRetry={() => { if (!runtime) void runtimeQuery.refetch(); if (!settings) void settingsQuery.refetch() }}
      onClose={() => { setSettingsOpen(false); setEnvironmentSettingsCategory(undefined) }}
    />}
    {settingsOpen && runtime && settings && <SettingsDrawer initialCategory={environmentSettingsCategory === 'storage' ? 'general' : environmentSettingsCategory} recordingBusy={globallyRecording || rehearsalRecordingLocked} open={settingsOpen} onOpenChange={open => { setSettingsOpen(open); if (!open) setEnvironmentSettingsCategory(undefined) }} runtime={runtime} settings={settings} onSaved={(saved: AppSettings) => {
      client.setQueryData(['settings'], saved)
      if (client.getQueryData(['audio-settings'])) client.setQueryData(['audio-settings'], saved)
      void engine.current.setOutputDevice(saved.audioOutputDeviceId)
        .then(() => setAvailableOutputChannelPairs(fixtureMode ? 6 : engine.current.availableOutputChannelPairs))
        .catch(() => setToast('无法切换到所选音频输出，请检查设备连接或权限'))
    }} onRefresh={() => { void runtimeQuery.refetch(); void tasksQuery.refetch() }} />}
    {exportOpen && song && practice && <ExportDialog open={exportOpen} onOpenChange={setExportOpen} song={song} practice={practice} onBeforeStart={saveNow} />}
    {metadataOpen && metadataSong && <MetadataDialog open={metadataOpen} onOpenChange={(open) => { setMetadataOpen(open); if (!open) setMetadataSong(null) }} song={metadataSong} onSaved={(updated) => { if (song?.id === updated.id) void replaceCurrentSong(updated); setMetadataSong(updated); void client.invalidateQueries({ queryKey: ['songs'] }) }} />}
    {songActionsOpen && <SongActionsDialog nativeSix={runtime?.nativeSix} open={songActionsOpen} onOpenChange={setSongActionsOpen} song={actionSong}
      onOpen={() => { if (actionSong) void openSong(actionSong) }}
      onEditMetadata={() => void editSongMetadata()}
      onImportLyrics={() => void importLyrics()}
      onReveal={() => { if (actionSong) void window.bandbuddy.library.openLocation(actionSong.id).catch(error => setToast(toUserErrorMessage(error, '无法打开歌曲文件夹'))) }}
      onReseparate={(mode) => { if (!actionSong) return; void window.bandbuddy.library.reSeparate(actionSong.id, mode).then(() => { setTasksOpen(true) }).catch((error) => setToast(toUserErrorMessage(error, '无法重新分轨，请重试'))) }}
      onDelete={() => { if (actionSong) void deleteSong(actionSong) }} />}
    </Suspense>
    {song && <PracticeSaveWarning persistence={practicePersistence} songId={song.id} />}
    {toast && <button className="toast" aria-live="polite" onClick={() => setToast('')}>{toast.startsWith('录音已保存 · ') ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}{toast}<span>×</span></button>}
  </div>
}

function NoSongPractice({ onLibrary, onImport }: { onLibrary(): void; onImport(): void }): React.JSX.Element {
  return <main className="page no-song-practice"><span><Library size={38} /></span><h1>还没有正在练习的歌曲</h1><p>从曲库选择一首已完成分轨的歌曲，或先导入新歌曲。</p><div><button className="outline-button" onClick={onLibrary}>返回曲库</button><button className="primary-button" onClick={onImport}><Plus size={18} />导入歌曲</button></div></main>
}

function useKeyboardShortcuts({
  song, practice, selectedStem, seek, togglePlayback, restartPlayback, cycleLoop, patchPractice, patchTrack, setSelectedStem, enabled
}: {
  song: SongDetail | null
  practice: PracticeState | null
  selectedStem: StemType
  seek(milliseconds: number): void
  togglePlayback(): Promise<void>
  restartPlayback(): void
  cycleLoop(): void
  patchPractice(patch: Partial<PracticeState>): void
  patchTrack(stem: StemType, patch: Partial<PracticeState['tracks'][number]>): void
  setSelectedStem(stem: StemType): void
  enabled: boolean
}): void {
  useEffect(() => {
    const listener = (event: KeyboardEvent): void => {
      if (!enabled || !song || !practice || event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.matches('input, textarea, select, button, [contenteditable="true"]') || target?.closest('[data-dialog-open="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="combobox"], [role="listbox"]')) return
      const currentMs = usePlayerStore.getState().currentMs
      const selected = practice.tracks.find((track) => track.stemType === selectedStem)
      const stemOrder = normalizeTrackOrder(practice.trackOrder, song.recordingTracks.map((track) => track.id))
        .map(getStemTypeFromTrackOrderKey)
        .filter((stemType): stemType is StemType => stemType !== null && song.stems.some((stem) => stem.type === stemType) && (song.sourceFormat === 'existing-stems' || isStemVisible(stemType, practice.guitarSplitEnabled, practice.vocalSplitEnabled)))
      const index = stemOrder.indexOf(selectedStem)
      if (event.repeat && !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-'].includes(event.key)) return
      if (event.code === 'Space') { event.preventDefault(); void togglePlayback() }
      else if (event.key === 'Home') { event.preventDefault(); restartPlayback() }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); seek(currentMs - (event.shiftKey ? 1000 : 5000)) }
      else if (event.key === 'ArrowRight') { event.preventDefault(); seek(currentMs + (event.shiftKey ? 1000 : 5000)) }
      else if (event.key === 'ArrowUp') { event.preventDefault(); setSelectedStem(stemOrder[Math.max(0, index - 1)] ?? selectedStem) }
      else if (event.key === 'ArrowDown') { event.preventDefault(); setSelectedStem(stemOrder[Math.min(stemOrder.length - 1, index + 1)] ?? selectedStem) }
      else if (event.key.toLowerCase() === 'a' && !event.repeat) patchPractice({ loopStartMs: currentMs, loopEndMs: null, loopEnabled: false })
      else if (event.key.toLowerCase() === 'b' && practice.loopStartMs !== null && !practice.loopEnabled && !event.repeat) cycleLoop()
      else if (event.key.toLowerCase() === 'l' && !event.repeat) cycleLoop()
      else if (event.key.toLowerCase() === 'm' && selected) {
        const patch = mixerMutePatch(selected, practiceMix(song, practice).solo)
        if (patch.solo) patchPractice({ tracks: practice.tracks.map(track => track === selected ? { ...track, ...patch } : track) })
        else patchTrack(selectedStem, patch)
      }
      else if (event.key.toLowerCase() === 's' && selected) patchTrack(selectedStem, { solo: !selected.solo })
      else if ((event.key === '+' || event.key === '=') && selected) patchTrack(selectedStem, { gainDb: clamp(selected.gainDb + 1, -60, 6) })
      else if (event.key === '-' && selected) patchTrack(selectedStem, { gainDb: clamp(selected.gainDb - 1, -60, 6) })
      else if (event.key === '0' && selected) patchTrack(selectedStem, { gainDb: 0 })
      else if (event.key === 'Escape' && !document.fullscreenElement) patchPractice({ loopStartMs: null, loopEndMs: null, loopEnabled: false })
    }
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [song, practice, selectedStem, seek, togglePlayback, restartPlayback, cycleLoop, patchPractice, patchTrack, setSelectedStem, enabled])
}
