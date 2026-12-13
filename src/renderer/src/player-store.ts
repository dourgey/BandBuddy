import { create } from 'zustand'
import { normalizeSongEq } from '@shared/equalizer.js'
import { createDefaultPracticeState, GUITAR_SPLIT_STEMS, VOCAL_SPLIT_STEMS, isStemVisible, normalizePitchSemitones, normalizeSelectedStemForGuitarMode, normalizeSelectedStemForVocalMode, normalizeTrackStates, type RecordingMeter, type PracticeState, type SongDetail, type StemType, type TrackState } from '@shared/domain.js'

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
  const selectedStem = normalizeSelectedStemForVocalMode(normalizeSelectedStemForGuitarMode(state.selectedStem, guitar), vocals) ?? 'vocals'
  const practice = guitar === previous.guitarSplitEnabled && vocals === previous.vocalSplitEnabled ? previous : {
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
    const guitarSplitEnabled = song.practice.guitarSplitEnabled ?? false
    const vocalSplitEnabled = Boolean(song.practice.vocalSplitEnabled && song.stems.some(s => s.type === 'lead_vocals') && song.stems.some(s => s.type === 'backing_vocals'))
    const selectedStem = song.sourceFormat === 'existing-stems'
      ? song.practice.selectedStem ?? song.stems[0]?.type ?? 'vocals'
      : normalizeSelectedStemForVocalMode(normalizeSelectedStemForGuitarMode(
        song.practice.selectedStem ?? 'vocals',
        guitarSplitEnabled
      ), vocalSplitEnabled) ?? 'vocals'
    return {
      song,
      practice: {
        ...createDefaultPracticeState(song.id),
        ...song.practice,
        eq: normalizeSongEq(song.practice.eq),
        guitarSplitEnabled,
        vocalSplitEnabled,
        selectedStem,
        pitchSemitones: normalizePitchSemitones(song.practice.pitchSemitones),
        ...(song.bpm === null ? {} : { metronomeBpm: song.bpm }),
        metronomeOffsetMs: song.beatOffsetMs,
        tracks: normalizeTrackStates(song.practice.tracks)
      },
      currentMs: song.practice.positionMs,
      selectedStem,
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
