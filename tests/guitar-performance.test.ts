import { describe, expect, it } from 'vitest'
import { demo } from '../site/guitar/demo.js'
import { activeAt, analysis, bendAt, drumKey, focusAt, fretAt, indexTrack, markersFor, pitch } from '../site/guitar/music.js'
import { planDrumBar } from '../site/guitar/drum-score.js'

const lead = indexTrack(demo.tracks[0])

describe('guitar visualization', () => {
  it('places cymbals and drums on the percussion staff and preserves demo playback onsets', () => {
    expect([49, 42, 51, 48, 45, 38, 43, 36, 44].map(key => drumKey(key).step))
      .toEqual([-2, -1, 0, 1, 2, 3, 5, 7, 9])
    const drums = demo.backing[1]
    const bars = drums.visual.bars
    const written = bars.flatMap(bar => bar.drumBeats!.flatMap(b => b.keys.map(key => [b.start, key])))
    expect(written.sort()).toEqual(drums.notes.map(n => [n.start, n.midi]).sort())
    const { groups, split } = planDrumBar(bars[0]!)
    expect(split).toBe(true)
    expect(groups.filter(group => !group.down).map(group => group.events.length)).toEqual([2, 2, 2, 2])
    expect(groups.some(group => group.down && group.events[0].keys.includes(36))).toBe(true)
  })

  it('uses the same pitch envelope for bends, held bends and releases', () => {
    const n = { start: 2, end: 4, bend: [
      { at: 0, semitones: 0 }, { at: .25, semitones: 2 },
      { at: .5, semitones: 2 }, { at: .75, semitones: 0 },
    ] }
    expect([2, 2.25, 2.5, 3, 3.25, 3.5, 4].map(t => bendAt(n, t))).toEqual([0, 1, 2, 2, 1, 0, 0])
  })

  it('eases a slide to its target and keeps both endpoints on screen', () => {
    const note = { start: 0, end: 1, fret: 15, slideTo: 4 }
    expect(fretAt(note, .4)).toBe(15)
    expect(fretAt(note, .7)).toBeCloseTo(9.5)
    expect(fretAt(note, 1)).toBe(4)
    const [left, right] = focusAt(lead, [note], 0, 390, null)
    expect(left).toBeLessThanOrEqual(4)
    expect(right).toBeGreaterThanOrEqual(15)
  })

  it('keeps a position steady during the opening phrase and moves at the body', () => {
    const focus = focusAt(lead, activeAt(lead, 0), 0, 1200, null)
    expect(focusAt(lead, activeAt(lead, .625), .625, 1200, focus)).toBe(focus)
    expect(focusAt(lead, [{fret: 22}], 3, 1200, focus)).toEqual([14, 22])
  })

  it('follows all the sounding strings without showing the previous attack twice', () => {
    const rhythm = indexTrack(demo.tracks[1])
    expect(activeAt(rhythm, 0)).toHaveLength(6)
    expect(activeAt(rhythm, .9375)).toHaveLength(4)
    expect(activeAt(rhythm, rhythm.duration)).toEqual([])
    expect(activeAt(lead, .625)[0]).toMatchObject({ string: 3, fret: 5 })
  })

  it('keeps capo-relative labels on the physical fretboard and includes slide destinations', () => {
    const track = indexTrack({ ...demo.tracks[0], capo: 2, notes: [
      { string: 1, start: 0, end: 1, fret: 0, midi: 66, slideTo: 22 },
    ] })
    expect(track.lastFret).toBe(24)
    const scale = analysis(track, track.measures[0]!, 'F#m', 'pentatonic', 4)
    const markers = markersFor(track, [0, 6], 'focus', [], 0, scale, 'pitch', pitch)
    expect(markers).toContainEqual({ string: 1, fret: 0, label: 'F♯', kind: 'root' })
    expect(markers.every((m: { fret: number }) => m.fret >= 0)).toBe(true)
  })

  it.each(['pentatonic', 'shape'])('covers every position on a 24-fret neck for %s', overlay => {
    const scale = analysis(lead, lead.measures[0]!, 'Am', overlay, 6)
    const markers = markersFor(lead, [4, 9], 'neck', [], 0, scale, 'degree', scale.degree, 24)
    const highE = markers.filter(m => m.string === 1)
    expect(highE.map(m => m.fret)).toEqual([0, 3, 5, 8, 10, 12, 15, 17, 20, 22, 24])
    expect(highE.filter(m => m.kind === 'root').map(m => m.fret)).toEqual([5, 17])
    expect(highE.at(-1)).toMatchObject({ label: '5', kind: 'scale' })
    expect(highE.filter(m => m.dim).map(m => m.fret)).toEqual(
      overlay === 'shape' ? [0, 3, 10, 12, 15, 17, 20, 22, 24] : []
    )
    expect(new Set(markers.map(m => m.string)).size).toBe(6)
    const focus = markersFor(lead, [4, 9], 'focus', [], 0, scale, 'degree', scale.degree, 24)
    expect(focus.length).toBeGreaterThan(0)
    expect(focus.every(m => m.fret >= 4 && m.fret <= 9)).toBe(true)
  })

  it('starts at the capo and ends at the physical neck limit with relative fret labels', () => {
    const track = indexTrack({ ...demo.tracks[0], capo: 2 })
    const scale = analysis(track, track.measures[0]!, 'F#m', 'pentatonic', 8)
    const label = (_midi: number, fret: number) => String(fret)
    const markers = markersFor(track, [6, 11], 'neck', [], 0, scale, 'fret', label, 24)
    expect(markers.every(m => m.fret >= 0 && m.fret <= 22)).toBe(true)
    expect(markers).toContainEqual({ string: 1, fret: 0, label: '0', kind: 'root' })
    expect(markers).toContainEqual({ string: 1, fret: 22, label: '22', kind: 'scale' })
  })

  it('maps diatonic notes across all four bass strings through fret 20', () => {
    const bass = indexTrack(demo.backing[0].visual)
    const scale = analysis(bass, bass.measures[0]!, 'C', 'diatonic', 4)
    const markers = markersFor(bass, [2, 8], 'neck', [], 0, scale, 'pitch', pitch)
    expect(new Set(markers.map(m => m.string))).toEqual(new Set([1, 2, 3, 4]))
    expect(markers.every(m => m.fret <= 20)).toBe(true)
    expect(markers).toContainEqual({ string: 4, fret: 0, label: 'E', kind: 'scale' })
    expect(markers).toContainEqual({ string: 4, fret: 20, label: 'C', kind: 'root' })
  })

  it('shows only the selected chord tones across a 22-fret neck and honors play-only views', () => {
    const scale = analysis(lead, { chord: 'E7' }, 'Am', 'chord', 6)
    const active = activeAt(lead, 0)
    const markers = markersFor(lead, [4, 9], 'neck', active, 0, scale, 'pitch', pitch)
    const lowE = markers.filter(m => m.string === 6)
    expect(lowE.map(m => m.fret)).toEqual([0, 4, 7, 10, 12, 16, 19, 22])
    const sounding = [{ string: 3, fret: 7, label: 'D', kind: 'active' }]
    expect(markers.filter(m => m.kind === 'active')).toEqual(sounding)
    expect(markersFor(lead, [4, 9], 'neck', active, 0, scale, 'play', pitch)).toEqual(sounding)
    expect(markersFor(lead, [4, 9], 'whole', active, 0, scale, 'pitch', pitch)).toEqual(sounding)
  })

  it('infers simultaneous triads only and respects a printed chord over a guess', () => {
    const notes = [60, 64, 67].map((midi, i) => ({ string: 3-i, midi, start: 0, end: 1, fret: 3+i }))
    const bar = { start: 0, end: 2 }
    const input = { ...demo.tracks[0], notes, bars: [bar] }
    expect(indexTrack(input).measures[0]).toMatchObject({ chord: 'C', inferred: true })
    expect(indexTrack({ ...input, bars: [{ ...bar, chord: 'Am7' }] }).measures[0])
      .toMatchObject({ chord: 'Am7', inferred: false })
    expect(indexTrack({ ...input, notes: notes.slice(0, 1) }).measures[0]?.chord).toBe('')
  })
})
