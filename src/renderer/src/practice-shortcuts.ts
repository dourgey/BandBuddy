import {
  isStemVisible, SILENT_GAIN_DB, STEM_META,
  type MixLevels, type MixSnapshot, type PracticeState, type SongDetail, type StemType
} from '@shared/domain.js'
import { activeRecordingTracks } from '@shared/practice-mix.js'

export type MixAction = 'listen' | 'backing' | 'source' | 'recording' | 'undo'

export function availableVoices(song: SongDetail, practice: PracticeState) {
  return song.stems.filter(stem => song.sourceFormat === 'existing-stems' ||
    isStemVisible(stem.type, practice.guitarSplitEnabled, practice.vocalSplitEnabled))
    .map(stem => ({
      value: stem.type,
      label: practice.tracks.find(track => track.stemType === stem.type)?.name || stem.name || STEM_META[stem.type].label
    }))
}

const levels = ({ muted, solo, gainDb }: MixLevels): MixLevels => ({ muted, solo, gainDb })
function sameLevels(a: MixLevels, b: MixLevels): boolean {
  return a.solo === b.solo && a.muted === b.muted && a.gainDb === b.gainDb
}

// Keep a single return point across several listening comparisons. Never replace
// a track object with a snapshot: names, routing, selected takes and FX stay live.
export function shortcutMix(song: SongDetail, practice: PracticeState, selected: StemType, action: MixAction) {
  const voices = new Set(availableVoices(song, practice).map(item => item.value))
  const liveTakes = activeRecordingTracks(song)
  const undo = action === 'undo'
  if ((undo && !practice.mixBeforeShortcut) || (action === 'recording' && !liveTakes.length)
    || (action === 'backing' && voices.size < 2)
    || ((action === 'listen' || action === 'backing') && !voices.has(selected))) return null
  const original: MixSnapshot = practice.mixBeforeShortcut ?? {
    stems: practice.tracks.map(track => ({ stemType: track.stemType, ...levels(track) })),
    recordings: song.recordingTracks.map(track => ({ id: track.id, ...levels(track) }))
  }
  const tracks = practice.tracks.map(track => {
    const prior = original.stems.find(value => value.stemType === track.stemType)
    if (undo) return prior ? { ...track, ...levels(prior) } : track
    if (!voices.has(track.stemType)) return track
    const target = track.stemType === selected
    const muted = action === 'backing' && target
    const originalGain = prior?.gainDb ?? track.gainDb
    return { ...track, muted, solo: action === 'listen' && target,
      gainDb: action === 'source' || originalGain <= SILENT_GAIN_DB ? 0 : originalGain }
  })
  const restore = { stems: original.stems, recordings: original.recordings.slice() }
  const recordings = (undo ? song.recordingTracks : liveTakes).flatMap(track => {
    const prior = original.recordings.find(item => item.id === track.id)
    if (!prior && undo) return []
    // A new recording may have been made since the first comparison.
    if (!prior) restore.recordings.push({ id: track.id, ...levels(track) })
    const gain = prior?.gainDb ?? track.gainDb
    const next = undo ? levels(prior!) : {
      solo: action === 'recording',
      muted: action === 'source' || (action !== 'recording' && (prior?.muted ?? track.muted)),
      gainDb: action === 'recording' && gain <= SILENT_GAIN_DB ? 0 : gain
    }
    return sameLevels(track, next) ? [] : [{ id: track.id, patch: next }]
  })
  return { practice: { tracks, mixBeforeShortcut: undo ? undefined : restore }, recordings }
}
