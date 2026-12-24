import { dbToGain, isStemVisible, SILENT_GAIN_DB, stemPlaybackGain, type PracticeState, type RecordingTake, type SongDetail, type TrackState } from './domain.js'

type MixTrack = Pick<TrackState, 'solo' | 'muted' | 'gainDb'>

/** Apply M/S only to sources present in this mix. A missing part, a muted
 * track or a fader at the silence floor must not silence the other tracks. */
export function mixSelection(tracks: readonly MixTrack[]) {
  const enabled = (track: MixTrack): boolean => !track.muted && Number.isFinite(track.gainDb) && track.gainDb > SILENT_GAIN_DB
  const solo = tracks.some(track => track.solo && enabled(track))
  return { solo, audible: (track: MixTrack) => enabled(track) && (!solo || track.solo) }
}

/** Derive temporary listening gains without rewriting the user's faders. */
export function listeningTracks(practice: PracticeState) {
  const mode = practice.listen
  if (!mode || mode === 'mix' || !practice.selectedStem) return practice.tracks
  return practice.tracks.map(track => {
    if (track.stemType !== practice.selectedStem) return track.solo ? { ...track, solo: false } : track
    return { ...track, muted: mode === 'backing', solo: mode === 'solo',
      gainDb: track.gainDb - (mode === 'guide' ? 9 : 0) }
  })
}

/** A selected take is a mixer track even while its replacement audio is loading. */
export function activeRecordingTracks(song: SongDetail, liveTrackId?: string) {
  const takes = new Map(song.recordingTakes.map(take => [take.id, take]))
  return song.recordingTracks.filter(track => {
    if (track.id === liveTrackId) return true
    const take = track.activeTakeId && takes.get(track.activeTakeId)
    return take && (!take.recordingTrackId || take.recordingTrackId === track.id)
  })
}

export function practiceMix(song: SongDetail, practice: PracticeState, liveTrackId?: string): { solo: boolean; gains: Map<string, number> } {
  const sources = new Map(song.stems.map(stem => [stem.type, stem]))
  const stems = listeningTracks(practice).filter(t => sources.has(t.stemType)
    && (song.sourceFormat === 'existing-stems' || isStemVisible(t.stemType, practice.guitarSplitEnabled, practice.vocalSplitEnabled)))
  const recordings = activeRecordingTracks(song, liveTrackId)
  const tracks = [...stems, ...(practice.listen && practice.listen !== 'mix' && practice.selectedStem ? recordings.map(track => ({ ...track, solo: false })) : recordings)]
  const { solo, audible } = mixSelection(tracks)
  const gains = new Map<string, number>()
  for (const track of tracks) {
    const id = 'stemType' in track ? track.stemType : track.id
    gains.set(id, audible(track)
      ? dbToGain(track.gainDb) * ('stemType' in track ? stemPlaybackGain(sources.get(track.stemType)) : 1) : 0)
  }
  return { solo, gains }
}

export function recordingMonitorGain(song: SongDetail, trackId: string, practice = song.practice): number {
  return (practiceMix(song, practice, trackId).gains.get(trackId) ?? 0) * dbToGain(practice.masterGainDb)
}

export function recordingPlaybackRate(take: RecordingTake, practice: PracticeState): number {
  return practice.playbackRate / take.playbackRate
}
export function recordingPitch(take: RecordingTake, practice: PracticeState): number {
  return (practice.pitchSemitones ?? 0) - (take.pitchSemitones ?? 0)
}
export function recordingPreviewUrl(take: RecordingTake, practice: PracticeState): string {
  const url = new URL(take.previewMediaUrl)
  url.searchParams.set('pitch', String(recordingPitch(take, practice)))
  return url.href
}
