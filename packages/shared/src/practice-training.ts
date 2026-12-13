import type { BeatGrid, PracticeSegment, PracticeState, SongDetail } from './domain.js'
import { STEM_META, GUITAR_SPLIT_STEMS, VOCAL_SPLIT_STEMS } from './domain.js'
import { activeLoopRange } from './playback.js'

export function resumeLabel(p: PracticeState): string | undefined {
  const s = p.segments?.find(s => s.id === p.selectedSegmentId)
  if (!s || !p.loopEnabled) return undefined
  const stem = p.selectedStem ?? s.stem
  const label = p.tracks.find(t => t.stemType === stem)?.name || STEM_META[stem]?.shortLabel
  return [s.name, label, Math.round(p.playbackRate * 100) + '%'].filter(Boolean).join(' · ')
}

export function restoreSegment(song: SongDetail, segment: PracticeSegment): Partial<PracticeState> {
  const valid = song.stems.some(stem => stem.type === segment.stem)
  const imported = song.sourceFormat === 'existing-stems'
  return {
    selectedSegmentId: segment.id, positionMs: segment.startMs, loopEnabled: true,
    loopStartMs: segment.startMs, loopEndMs: Math.min(song.durationMs, segment.endMs),
    playbackRate: segment.playbackRate, pitchSemitones: segment.pitchSemitones,
    selectedStem: segment.stem, listen: valid ? segment.listen : 'mix',
    guitarSplitEnabled: !imported && segment.guitarSplitEnabled && GUITAR_SPLIT_STEMS.every(t => song.stems.some(s => s.type === t)),
    vocalSplitEnabled: !imported && segment.vocalSplitEnabled && VOCAL_SPLIT_STEMS.every(t => song.stems.some(s => s.type === t))
  }
}

export function nearestBeat(atMs: number, practice: PracticeState, grid?: BeatGrid, downbeat = false): number {
  const times = downbeat ? grid?.downbeatsMs : grid?.beatsMs
  if (times?.length && grid && grid.bpm === practice.metronomeBpm && grid.beatOffsetMs === practice.metronomeOffsetMs) {
    let lo = 0, hi = times.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (times[mid]! < atMs) lo = mid + 1
      else hi = mid
    }
    const before = times[Math.max(lo - 1, 0)]!, after = times[Math.min(lo, times.length - 1)]!
    return atMs - before <= after - atMs ? before : after
  }
  const step = 60000 / practice.metronomeBpm
  return Math.max(0, Math.round((atMs - practice.metronomeOffsetMs) / step) * step + practice.metronomeOffsetMs)
}

// Count transport wraps only. A seek, interrupted take or range edit cannot
// convert a partial pass into a completed repetition.
export class LoopTrainer {
  private armed = false
  private passes = 0
  private key = ''

  start(p: PracticeState | null, positionMs: number): void {
    const loop = p && activeLoopRange(p)
    this.armed = Boolean(loop && positionMs <= loop.startMs + 1)
    this.passes = 0
    this.key = p ? this.signature(p) : ''
  }

  private signature(p: PracticeState): string {
    return [p.songId, p.loopStartMs, p.loopEndMs, p.playbackRate, p.trainer?.repeats, p.trainer?.step, p.trainer?.target].join('/')
  }

  wrap(p: PracticeState, blocked: boolean): number | null {
    if (!p.trainer || !activeLoopRange(p) || blocked || p.playbackRate >= p.trainer.target) {
      this.start(null, 0)
      return null
    }
    const key = this.signature(p)
    if (!this.armed || key !== this.key) {
      this.start(p, p.loopStartMs!)
      return null
    }
    if (++this.passes < p.trainer.repeats) return null
    const playbackRate = Math.min(p.trainer.target, Math.round((p.playbackRate + p.trainer.step / 100) * 1000) / 1000)
    this.start({ ...p, playbackRate }, p.loopStartMs!)
    return playbackRate
  }
}
