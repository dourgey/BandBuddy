import { describe, expect, it } from 'vitest'
import { exporter, importer, Settings } from '../site/guitar/vendor/alphaTab.js'
import { parseScore, buildTrack, buildSong } from '../site/guitar/score.js'
import { planDrumBar } from '../site/guitar/drum-score.js'

// Exercise actual compressed GP bytes rather than mock alphaTab objects.
function exportScore(tex: string) {
  const score = importer.ScoreLoader.loadAlphaTex(tex)
  return new exporter.Gp7Exporter().export(score, new Settings())
}

function loadGuitar(tex: string) {
  const file = parseScore(exportScore(tex))
  return buildTrack(file.tracks[0]!)
}

describe('website Guitar Pro reader', () => {
  it('lists only playable guitars, maps string direction, and applies Drop D and capo exactly once', () => {
    const file = parseScore(exportScore(String.raw`
      \title "Slow Train" \artist "BandBuddy"
      \track "Lead" \instrument 30 \capo 2 \tuning (e4 b3 g3 d3 a2 d2)
      :4 (5.1 5.2 5.3) 0.6 :2 7.1{b(0 4 4 0)}
      \track "Rhythm" \instrument 25 :1 0.1
      \track "Bass Guitar" \instrument 33 :1 0.4
      \track "Guitar" \instrument 0 \tuning (e4 b3 g3 d3 a2 e2) :1 0.1
      \track "Empty" \instrument 25 :1 r
      \track "Drums" \instrument percussion :4 38 38 38 38
    `))
    expect(file).toMatchObject({ title: 'Slow Train', artist: 'BandBuddy' })
    expect(file.tracks.map((track: {name: string}) => track.name)).toEqual(['Lead', 'Rhythm'])
    const lead = buildTrack(file.tracks[0]!)
    expect(lead).toMatchObject({ tuning: [64, 59, 55, 50, 45, 38], capo: 2 })
    expect(lead.notes).toHaveLength(5)
    expect(lead.notes[0]).toMatchObject({ fret: 5, string: 1, midi: 71 })
    expect(lead.notes[3]).toMatchObject({ fret: 0, string: 6, midi: 40 })
    expect(lead.notes[4]?.bend?.map((p: {semitones: number}) => p.semitones)).toEqual([0, 2, 2, 0])
    expect(buildTrack(file.tracks[1]!).notes[0]).toMatchObject({ fret: 0, string: 1, midi: 64 })
  })

  it('splits playable guitars and accompaniment on one repeated, variable-tempo timeline', () => {
    const source = importer.ScoreLoader.loadAlphaTex(String.raw`
      \title "Ensemble" \tempo 120
      \track "Lead" \instrument 30 . \ro :4 0.6 3.5 2.4{tempo 60} 0.4 | \rc 2 :1 0.3
      \track "Bass" \instrument 33 :4 0.4 3.3 2.2 0.2 | :1 2.1
      \track "Keys" \instrument 0 \voice :2 c4 e4 | :1 c4 \voice :1 g3 | :1 g3
      \track "Rhythm" \instrument 25 :1 0.1 | :1 0.1
      \track "Drums" \instrument percussion :4 36 38 42 46 | :1 49
      \track "Empty" \instrument 0 :1 r
      \track "Empty guitar" \instrument 25 :1 r
    `)
    source.tracks[1]!.playbackInfo.volume = 12
    source.tracks[1]!.playbackInfo.balance = 4
    const file = parseScore(new exporter.Gp7Exporter().export(source, new Settings()))
    const { title, tracks, backing } = structuredClone(buildSong(file))
    expect(title).toBe('Ensemble')
    expect(tracks).toMatchObject([
      { id: 0, name: 'Lead', duration: 14 }, { id: 3, name: 'Rhythm', duration: 14 }
    ])
    expect(backing).toMatchObject([
      { id: 1, name: 'Bass', volume: .8, pan: -.5 }, { id: 2, name: 'Keys' }, { id: 4, name: 'Drums' }
    ])
    const [bass, keys, drums] = backing
    if (!bass || !keys || !drums) throw new Error('Missing backing tracks')
    const range = ({ start, end }: { start: number, end: number }) => [start, end]
    expect(bass.notes.map(range)).toEqual(tracks[0]!.notes.map(range))
    expect(bass.notes[0]).toMatchObject({ midi: 28, program: 33, percussion: false })
    expect(bass.notes[0]?.velocity).toBeCloseTo(95 / 127)
    expect(keys.notes.slice(0, 3).map(range)).toEqual([[0, 1], [0, 3], [1, 3]])
    expect(keys.notes[0]).toMatchObject({ midi: 60, program: 0, percussion: false })
    expect(drums.notes.map(range)).toEqual(bass.notes.map(range))
    expect(drums.notes[0]).toMatchObject({ midi: 36, percussion: true })
    expect(drums.notes[6]).toMatchObject({ midi: 38, percussion: true, start: 7.5 })
  })

  it('keeps the guitar downbeat aligned after a backing grace note', () => {
    const file = parseScore(exportScore(String.raw`
      \tempo 120
      \track "Lead" \instrument 30 :1 0.6
      \track "Bass" \instrument 33 :4 0.4{gr} 3.3 2.2 0.2 2.1
    `))
    const { tracks, backing } = buildSong(file)
    expect(backing[0]!.notes[0]).toMatchObject({ start: 0, end: .0625 })
    expect(backing[0]!.notes[1]!.start).toBe(tracks[0]!.notes[0]!.start)
    expect(tracks[0]!.notes[0]).toMatchObject({ start: .0625, end: 2.0625 })
    expect(tracks[0]).toEqual(buildTrack(file.tracks[0]!))
  })

  it('expands first and second endings, preserving note identity across repeats', () => {
    const { bars, notes, duration } = loadGuitar(String.raw`\tempo 120 \instrument 25 . \ro :4 0.6 3.5 2.4 0.4 | \ae 1 \rc 2 :1 2.3 | \ae 2 :1 2.2`)
    expect(bars.map((b: {number: number}) => b.number)).toEqual([1, 2, 1, 3])
    expect(notes[5]).toMatchObject({ start: 4, sourceId: notes[0]!.sourceId })
    expect(duration).toBe(8)
  })

  it('uses both tempos within a bar', () => {
    const { notes, bars, duration } = loadGuitar(String.raw`\tempo 120 \instrument 25 . :4 0.6 3.5 2.4{tempo 60} 0.4`)
    expect(bars[0]?.tempos?.at(-1)).toEqual({ start: 1, bpm: 60 })
    expect(notes[2]).toMatchObject({ start: 1, end: 2 })
    expect(duration).toBe(3)
  })

  it('retains an independent sustained bass voice when the melody moves', () => {
    const { notes } = loadGuitar(String.raw`\tempo 120 \instrument 25 . \voice :1 0.6 \voice :4 0.1 2.1 3.1 0.1`)
    expect(notes[0]).toMatchObject({ start: 0, end: 2, string: 6, voice: 0 })
    expect(notes[4]).toMatchObject({ start: 1.5, end: 2, string: 1, voice: 1 })
  })

  it('preserves let-ring, ties, bends, chord annotations and key signatures', () => {
    const { notes, bars } = loadGuitar(String.raw`\tempo 120 \instrument 25 . \ks D :4 0.6{lr} 3.5{ch "G"} 2.4 -.4 | :4 2.3 2.2 1.1{b(0 4 0)} -.1`)
    expect(bars[0]).toMatchObject({ key: 'D', chords: [{ name: 'G', start: 0.5 }] })
    expect(notes[0]).toMatchObject({ start: 0, end: 2 })
    expect(notes[2]).toMatchObject({ start: 1, end: 2, tied: true })
    expect(notes[5]).toMatchObject({ start: 3, end: 4, tied: true })
    expect(notes[5]?.bend?.at(-1)?.at).toBe(0.5)
    expect(notes).toHaveLength(6)
  })

  it('keeps pull-offs and slide destinations on the right string', () => {
    const { notes, bars } = loadGuitar(String.raw`\tempo 120 \instrument 25 . \ts (3 4) :4 8.2{h} 5.2{sl} 7.2 | :4 x.6 0.5{pm} 3.2{v}`)
    expect(bars[0]).toMatchObject({ numerator: 3, denominator: 4 })
    expect(notes[0]).toMatchObject({ technique: 'P', string: 2, hammerTo: 5 })
    expect(notes[1]).toMatchObject({ string: 2, slideTo: 7 })
    expect(notes[3]?.dead).toBe(true)
    expect(notes[4]?.palmMute).toBe(true)
    expect(notes[5]?.vibrato).toBe(true)
  })

  it('retains a seventh string', () => {
    const { notes } = loadGuitar(String.raw`\title "Lead" \instrument 25 \tuning (e4 b3 g3 d3 a2 e2 b1) . :4 0.7 1.1 2.1 3.1`)
    expect(notes[0]).toMatchObject({ midi: 35, string: 7, fret: 0 })
  })

  it('retains an eighth string', () => {
    const { notes } = loadGuitar(String.raw`\instrument 25 \tuning (e4 b3 g3 d3 a2 e2 b1 f#1) . 0.8.1`)
    expect(notes[0]).toMatchObject({ midi: 30, string: 8, fret: 0 })
  })

  it('rejects a non-score file, an incomplete legacy file, or a score without a playable instrument', () => {
    expect(() => parseScore(new Uint8Array(1))).toThrow(/无法识别/)
    expect(() => parseScore(oldScore(false).subarray(0, 120))).toThrow(/读取失败/)
    const unsupported = oldScore(false)
    unsupported.write('FICHIER GUITARE PRO v1.05', 1)
    expect(() => parseScore(unsupported)).toThrow(/转换/)
    expect(() => parseScore(exportScore(String.raw`\track "Piano" \instrument 0 :1 c4`))).toThrow(/轨道/)
  })

  it('preserves the string and fret for a standalone bass, including the twentieth fret', () => {
    const file = parseScore(exportScore(String.raw`\track "Bass" \instrument 33 \tuning (g2 d2 a1 e1) . :4 0.4 5.3 7.2 20.1`))
    const song = buildSong(file)
    expect(song.tracks).toHaveLength(0)
    const bass = song.backing[0]?.visual
    expect(bass).toMatchObject({ kind: 'bass', tuning: [43,38,33,28] })
    expect(bass?.notes).toMatchObject([
      {string:4, fret:0, midi:28}, {string:3, fret:5}, {string:2, fret:7}, {string:1, fret:20},
    ])
  })

  it('supports drum-only GP files and maps simultaneous attacks from the actual GM part', () => {
    const file = parseScore(exportScore(String.raw`\track "Kit" \instrument percussion . :4 (36 49) 42 38 46`))
    const { backing } = buildSong(file)
    expect(backing).toHaveLength(1)
    const part = backing[0]
    if (!part?.visual) throw new Error('Missing drum track')
    expect(part.visual.kind).toBe('drums')
    expect(part.visual.notes).toBe(part.notes)
    expect(part.notes.slice(0,2).map(n => n.midi).sort()).toEqual([36,49])
    expect(part.notes[0]!.start).toBe(part.notes[1]!.start)
    const first = part.visual.bars[0]?.drumBeats?.[0]
    expect(first).toMatchObject({ duration: 4, voice: 0, start: 0 })
    expect(first?.keys.slice().sort()).toEqual([36, 49])
  })

  it('keeps written percussion rests and beams eighth notes by compound beat', () => {
    const file = parseScore(exportScore(String.raw`\track "Kit" \instrument percussion .
      \ts 6 8 :8 42 42 38 42 42 38 | :8 36 r 44 :4 r :8 46`))
    const [first, second] = buildSong(file).backing[0]?.visual?.bars ?? []
    if (!first || !second?.drumBeats) throw new Error('Missing drum measures')
    const plan = planDrumBar(first)
    expect(plan.groups.map(g => g.events.length)).toEqual([3, 3])
    expect(planDrumBar(first)).toBe(plan)
    expect(second.drumBeats.map(b => b.keys)).toEqual([[36], [], [44], [], [46]])
    expect(second.drumBeats.map(b => b.duration)).toEqual([8, 8, 8, 4, 8])
  })

  it('keeps the 24th fret in the tab and in the playable bar', () => {
    const track = loadGuitar(String.raw`\instrument 30 . :4 22.1 23.1 24.1 24.2`)
    expect(track.notes[2]).toMatchObject({ fret:24, string:1, midi:88 })
    expect(track.notes[3]?.end).toBeCloseTo(track.duration)
  })

  it.each([false, true])('reads synthetic .gtp headers and six-string note masks (GP2=%s)', gp2 => {
    const file = parseScore(oldScore(gp2))
    expect(file.title).toBe('Early Blues')
    expect(file.tracks).toHaveLength(1)
    const track = buildTrack(file.tracks[0]!)
    expect(track.duration).toBe(2)
    expect(track.notes[3]).toMatchObject({ fret: 7, string: 1, midi: gp2 ? 72 : 71, start: 1.5 })
    expect(track.notes[3]?.bend?.at(-1)?.semitones).toBe(2)
  })
})

// Small, deterministic test scores for the single- and eight-track layouts.
function oldScore(gp2: boolean) {
  const bytes = Buffer.alloc(1024)
  let offset = 0
  const u8 = (...fields: number[]) => { for (const field of fields) bytes.writeUInt8(field, offset++) }
  const i32 = (n: number) => { offset = bytes.writeInt32LE(n, offset) }
  const text = (s: string) => { u8(s.length + 1, s.length); offset += bytes.write(s, offset) }
  const version = gp2 ? 'FICHIER GUITAR PRO v2.21' : 'FICHIER GUITARE PRO v1.01'
  u8(version.length)
  bytes.write(version, offset)
  offset = 31
  text('Early Blues')
  text('BandBuddy')
  text('')
  i32(120)
  i32(0)
  if (gp2) i32(0)
  const tracks = gp2 ? 8 : 1
  for (let i = 0; i < tracks; ++i) {
    if (gp2) i32(6)
    for (const pitch of [64, 59, 55, 50, 45, 40]) i32(pitch)
  }
  i32(1)
  for (let i = 0; i < tracks; ++i) {
    i32(i ? 33 : 25)
    if (gp2) {
      i32(22)
      text(i ? 'Bass' : 'Lead')
      offset += 17
      i32(1)
    }
  }
  if (gp2) offset += 10
  u8(4, 4)
  offset += 6
  u8(0, 0, 4)
  offset += 12 * tracks - 3 + 2
  u8(0)
  for (const fret of [0, 3, 5, 7]) {
    i32(0)
    u8(0, 0)
    if (gp2) u8(0)
    u8(32, fret === 7 ? 32 : 0)
    if (gp2) u8(0)
    u8(fret)
    if (gp2) u8(5)
    if (fret === 7) u8(5, 0, 0, 0, 0, 0, 0, 224, 0)
  }
  return bytes.subarray(0, offset)
}
