import { describe, expect, it } from 'vitest'
import { demo } from '../site/tools/guitar/demo.js'
import { activeAt, analysis, bendAt, focusAt, fretAt, indexTrack, markersFor, pitch } from '../site/tools/guitar/music.js'

const lead = indexTrack(demo.tracks[0])

describe('guitar visualization', () => {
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
    const scale = analysis(track, track.measures[0], 'F#m', 'pentatonic', 4)
    const markers = markersFor(track, [0, 6], 'focus', [], 0, scale, 'pitch', pitch)
    expect(markers).toContainEqual({ string: 1, fret: 0, label: 'F♯', kind: 'root' })
    expect(markers.every((m: { fret: number }) => m.fret >= 0)).toBe(true)
  })

  it('infers simultaneous triads only and respects a printed chord over a guess', () => {
    const notes = [60, 64, 67].map((midi, i) => ({ string: 3-i, midi, start: 0, end: 1, fret: 3+i }))
    const bar = { start: 0, end: 2 }
    const input = { ...demo.tracks[0], notes, bars: [bar] }
    expect(indexTrack(input).measures[0]).toMatchObject({ chord: 'C', inferred: true })
    expect(indexTrack({ ...input, bars: [{ ...bar, chord: 'Am7' }] }).measures[0])
      .toMatchObject({ chord: 'Am7', inferred: false })
    expect(indexTrack({ ...input, notes: notes.slice(0, 1) }).measures[0].chord).toBe('')
  })
})
