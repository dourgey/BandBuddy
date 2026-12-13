import { dbToGain, isStemVisible, stemPlaybackGain, type PracticeState, type RecordingTake, type SongDetail } from './domain.js'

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
export function practiceMix(song: SongDetail, practice: PracticeState, liveTrackId?: string): { solo: boolean; gains: Map<string, number> } {
  const stems = listeningTracks(practice).filter(t => song.stems.some(s => s.type === t.stemType)
    && (song.sourceFormat === 'existing-stems' || isStemVisible(t.stemType, practice.guitarSplitEnabled, practice.vocalSplitEnabled)))
  const recordings = song.recordingTracks.filter(t => t.id === liveTrackId || song.recordingTakes.some(take => take.id === t.activeTakeId))
  const focused = practice.listen && practice.listen !== 'mix'
  const solo = stems.some(t => t.solo && !t.muted) || (!focused && recordings.some(t => t.solo && !t.muted))
  const gains = new Map<string, number>()
  for (const track of [...stems, ...recordings]) {
    const id = 'stemType' in track ? track.stemType : track.id
    gains.set(id, !track.muted && (!solo || (track.solo && (!focused || 'stemType' in track)))
      ? dbToGain(track.gainDb) * ('stemType' in track ? stemPlaybackGain(song.stems.find(s => s.type === id)) : 1) : 0)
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
