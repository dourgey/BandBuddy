import { create } from 'zustand'
import { normalizeSongEq } from '@shared/equalizer.js'
import {
  GUITAR_SPLIT_STEMS, VOCAL_SPLIT_STEMS, PLAYBACK_RATE_MIN, PLAYBACK_RATE_MAX,
  createDefaultPracticeState, isStemVisible, normalizePitchSemitones, normalizeSelectedStemForGuitarMode,
  normalizeSelectedStemForVocalMode, normalizeTrackStates,
  type RecordingMeter, type PracticeState, type SongDetail, type StemType, type TrackState
} from '@shared/domain.js'
import { MIN_LOOP_DURATION_MS } from '@shared/playback.js'

/** Restore only selections and ranges that still exist in the current song. */
export function restorePractice(song: SongDetail): PracticeState & { selectedStem: StemType } {
  const saved = { ...createDefaultPracticeState(song.id), ...song.practice }
  const hasStem = (type: StemType): boolean => song.stems.some(stem => stem.type === type)
  const guitarSplitEnabled = Boolean(saved.guitarSplitEnabled && GUITAR_SPLIT_STEMS.every(hasStem))
  const vocalSplitEnabled = Boolean(saved.vocalSplitEnabled && VOCAL_SPLIT_STEMS.every(hasStem))
  const imported = song.sourceFormat === 'existing-stems'
  const requested = imported ? saved.selectedStem : normalizeSelectedStemForVocalMode(
    normalizeSelectedStemForGuitarMode(saved.selectedStem, guitarSplitEnabled), vocalSplitEnabled)
  const selectedStem = requested && hasStem(requested) ? requested
    : song.stems.find(stem => imported || isStemVisible(stem.type, guitarSplitEnabled, vocalSplitEnabled))?.type ?? 'vocals'
  const positionMs = Number.isFinite(saved.positionMs) && saved.positionMs >= 0 && saved.positionMs < song.durationMs ? saved.positionMs : 0
  const start = saved.loopStartMs, end = saved.loopEndMs
  const loopStartMs = start !== null && Number.isFinite(start) && start >= 0 && start <= song.durationMs - MIN_LOOP_DURATION_MS ? start : null
  const loopEndMs = loopStartMs !== null && end !== null && Number.isFinite(end)
    && end - loopStartMs >= MIN_LOOP_DURATION_MS && end <= song.durationMs ? end : null
  const bpm = song.bpm ?? saved.metronomeBpm
  return {
    ...saved, songId: song.id, positionMs, loopStartMs, loopEndMs,
    loopEnabled: saved.loopEnabled && loopEndMs !== null,
    playbackRate: saved.playbackRate >= PLAYBACK_RATE_MIN && saved.playbackRate <= PLAYBACK_RATE_MAX ? saved.playbackRate : 1,
    eq: normalizeSongEq(saved.eq),
    guitarSplitEnabled, vocalSplitEnabled, selectedStem,
    pitchSemitones: normalizePitchSemitones(saved.pitchSemitones),
    metronomeBpm: bpm >= 20 && bpm <= 400 ? bpm : 120,
    metronomeOffsetMs: song.beatOffsetMs,
    tracks: normalizeTrackStates(saved.tracks)
  }
}

export function patchTrackStates(
  tracks: readonly TrackState[],
  stemType: StemType,
  patch: Partial<TrackState>,
  guitarSplitEnabled = false,
  importedStems = false,
  vocalSplitEnabled = false
): TrackState[] {
  const enablesSolo = patch.solo === true
  return tracks.map((track) => {
    if (track.stemType !== stemType) {
      return enablesSolo && track.solo && (importedStems || isStemVisible(track.stemType, guitarSplitEnabled, vocalSplitEnabled))
        ? { ...track, solo: false }
        : track
    }
    const next = { ...track, ...patch }
    if (patch.solo === true) next.muted = false
    if (patch.muted === true) next.solo = false
    return next
  })
}

interface PlayerStore {
  song: SongDetail | null
  practice: PracticeState | null
  currentMs: number
  playing: boolean
  selectedStem: StemType
  loadSong(song: SongDetail): void
  updateSongDetails(song: SongDetail): void
  unload(): void
  setPlaying(playing: boolean): void
  setCurrentMs(currentMs: number): void
  patchPractice(patch: Partial<PracticeState>): void
  patchTrack(stemType: StemType, patch: Partial<PracticeState['tracks'][number]>): void
  setSelectedStem(stemType: StemType): void
}

function refreshedSong(state: PlayerStore, song: SongDetail): Partial<PlayerStore> {
  const previous = state.practice ?? song.practice
  if (song.sourceFormat === 'existing-stems') return { song: { ...song, practice: previous } }
  const guitar = previous.guitarSplitEnabled && GUITAR_SPLIT_STEMS.every(type => song.stems.some(stem => stem.type === type))
  const vocals = previous.vocalSplitEnabled && VOCAL_SPLIT_STEMS.every(type => song.stems.some(stem => stem.type === type))
  const requested = normalizeSelectedStemForVocalMode(normalizeSelectedStemForGuitarMode(state.selectedStem, guitar), vocals)
  const selectedStem = requested && song.stems.some(stem => stem.type === requested) ? requested : 'vocals'
  const practice = guitar === previous.guitarSplitEnabled && vocals === previous.vocalSplitEnabled && selectedStem === state.selectedStem ? previous : {
    ...previous, selectedStem, guitarSplitEnabled: guitar, vocalSplitEnabled: vocals, listen: 'mix' as const
  }
  return { song: { ...song, practice }, practice, selectedStem }
}

export const usePlayerStore = create<PlayerStore>((set) => ({
  song: null,
  practice: null,
  currentMs: 0,
  playing: false,
  selectedStem: 'vocals',
  loadSong: (song) => set(() => {
    const practice = restorePractice(song)
    return {
      song: { ...song, practice },
      practice,
      currentMs: practice.positionMs,
      selectedStem: practice.selectedStem,
      playing: false
    }
  }),
  updateSongDetails: (song) => set((state) => state.song?.id === song.id
    ? refreshedSong(state, song)
    : state),
  unload: () => set({ song: null, practice: null, currentMs: 0, playing: false }),
  setPlaying: (playing) => set((state) => state.playing === playing ? state : { playing }),
  setCurrentMs: (currentMs) => set((state) => state.currentMs === currentMs ? state : { currentMs }),
  patchPractice: (patch) => set((state) => {
    if (!state.practice) return state
    const guitarSplitEnabled = patch.guitarSplitEnabled ?? state.practice.guitarSplitEnabled
    const vocalSplitEnabled = patch.vocalSplitEnabled ?? state.practice.vocalSplitEnabled
    const selectedStem = state.song?.sourceFormat === 'existing-stems'
      ? patch.selectedStem ?? state.selectedStem
      : normalizeSelectedStemForVocalMode(normalizeSelectedStemForGuitarMode(
        patch.selectedStem ?? state.selectedStem,
        guitarSplitEnabled
      ), vocalSplitEnabled) ?? 'vocals'
    return {
      selectedStem,
      practice: {
        ...state.practice,
        ...(patch.tracks ? { listen: 'mix' as const } : {}),
        ...patch,
        eq: patch.eq ? normalizeSongEq(patch.eq) : state.practice.eq,
        guitarSplitEnabled,
        vocalSplitEnabled,
        selectedStem,
        pitchSemitones: normalizePitchSemitones(patch.pitchSemitones ?? state.practice.pitchSemitones)
      }
    }
  }),
  patchTrack: (stemType, patch) => set((state) => state.practice ? {
    practice: {
      ...state.practice,
      listen: 'mix',
      tracks: patchTrackStates(state.practice.tracks, stemType, patch, state.practice.guitarSplitEnabled, state.song?.sourceFormat === 'existing-stems', state.practice.vocalSplitEnabled)
    }
  } : state),
  setSelectedStem: (selectedStem) => set((state) => ({
    selectedStem,
    practice: state.practice ? { ...state.practice, selectedStem } : state.practice
  }))
}))

/** High frequency input levels are independent of the application/transport tree. */
export const useRecordingMeterStore = create<{ meter: RecordingMeter; setMeter(meter: RecordingMeter): void }>((set) => ({
  meter: { peak: [0, 0], rms: [0, 0], clipped: false, sourcePositionMs: 0, recording: false },
  setMeter: (meter) => set({ meter })
}))
