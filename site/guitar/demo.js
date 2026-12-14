// Original four-part étude. Tokens are string:fret, with 8 eighth-note slots per bar.
// A dash extends the preceding note. Chord grips below run from string 6 to 1.
const tuning = [64, 59, 55, 50, 45, 40]
const grips = {
  Am7: [5, 7, 5, 5, 5, 5], D7: [-1, 5, 7, 5, 7, 5], Em7: [-1, 7, 9, 7, 8, 7],
  Fmaj7: [-1, 8, 10, 9, 10, 8], G: [3, 5, 5, 4, 3, 3], E7: [-1, 7, 9, 7, 9, 7],
}
const music = [
  ['Am7', '3:7b - 3:5 3:7 2:5 2:8 2:5 3:7'],
  ['D7', '3:5 3:7 2:5 2:8b - 2:8 2:5 3:7'],
  ['Am7', '1:5 1:8p 1:5 2:8 2:5 3:7 3:5 4:7'],
  ['Em7', '4:5s 4:9 3:7 3:9 2:8v - - 2:10'],
  ['Fmaj7', '2:10 1:8 2:10p 2:8 3:9 3:10 2:10 1:8'],
  ['G', '1:10b - 1:10 1:8 2:10 2:8 3:9s 3:12'],
  ['Am7', '2:13 1:12 1:15b - 1:12 2:15 2:13 3:14'],
  ['E7', '3:13 2:12 2:15 1:12v - - 2:12s 2:5'],
  ['Am7', '4:7 3:5h 3:7 2:5 3:7b - 3:5 4:7'],
  ['D7', '4:7 3:5 3:7 2:5 2:7v - 2:8 2:7'],
  ['Am7', '2:5 3:7p 3:5 4:7 4:5 5:7 5:5 6:8'],
  ['Em7', '6:0 4:2 3:0 3:2 2:0 2:3 1:0 1:3s'],
  ['Fmaj7', '1:5 1:8 2:6 2:5 3:5h 3:7 2:5 2:6'],
  ['G', '2:8 3:7 3:9 2:8 2:10s 2:12 1:10 1:12'],
  ['E7', '1:15b - 1:12 2:15 2:12 3:13 3:14 2:12'],
  ['Am7', '1:12 2:13 3:14 2:13 3:14v - - -'],
]
const bars = music.map(([chord], index) => ({
  number: index + 1, chord, key: 'Am', start: index * 2.5, end: (index + 1) * 2.5,
  numerator: 4, denominator: 4, bpm: 96,
}))

function note(string, fret, start, end) {
  return { string, fret, midi: tuning[string - 1] + fret, start, end }
}

function lead() {
  const notes = []
  for (const [i, [, phrase]] of music.entries()) {
    for (const [slot, token] of phrase.split(' ').entries()) {
      const start = bars[i].start + slot * .3125
      if (token === '-') {
        notes.at(-1).end += .3125
        continue
      }
      const [s, f] = token.split(':')
      const n = note(Number(s), parseInt(f), start, start + .3125)
      if (notes.at(-1)?.technique === 'SL') notes.at(-1).slideTo = n.fret
      n.technique = ({ b: 'B', h: 'H', p: 'P', v: '~', s: 'SL' })[f.at(-1)]
      if (n.technique === 'B') n.bend = [0, .03, .16, .4, .8, 1.32, 1.85, 2, 2].map((semitones, j) => ({ at: j / 8, semitones }))
      n.vibrato = n.technique === '~'
      notes.push(n)
    }
  }
  return notes
}

function rhythm() {
  return bars.flatMap(({ start, chord }) => [
    [0, 3, 6], [3, 5, 4], [5, 6, 3], [6, 8, 5],
  ].flatMap(([slot, stop, strings]) => grips[chord].flatMap((fret, index) =>
    fret < 0 || 6 - index > strings ? [] :
      [note(6 - index, fret, start + slot * .3125, start + stop * .3125)])))
}

const bassTuning = [43, 38, 33, 28]
const roots = { Am7: [4, 5], D7: [3, 5], Em7: [3, 7], Fmaj7: [4, 1], G: [4, 3], E7: [3, 7] }
function bassLine() {
  return bars.flatMap(({start, chord}) => {
    const [s, f] = roots[chord]
    return [[0,s,f,2], [2,s-1,f+2,1], [3,s,f,1], [4,s-2,f+2,2], [6,s-1,f+2,1], [7,s,f,1]]
      .map(([slot,string,fret,hold]) => ({
        start: start + slot * .3125, end: start + (slot + hold * .91) * .3125,
        midi: bassTuning[string-1] + fret, string, fret, program: 33, velocity: slot % 2 ? .66 : .88,
      }))
  })
}
function groove() {
  const notes = []
  const measures = bars.map((bar, i) => {
    const drumBeats = []
    function beat(voice, slot, duration, ...hits) {
      const start = bar.start + slot * .3125
      drumBeats.push({ voice, start, offset: slot / 2, duration, keys: hits.map(([key]) => key) })
      for (const [midi, velocity] of hits) {
        notes.push({ midi, velocity, program: 0, percussion: true, start, end: start + .125 })
      }
    }
    for (let s=0; s<8; s++) {
      if (i % 4 === 3 && s >= 5) {
        beat(0, s, 16, [[48,45,43][s-5], .88])
        beat(0, s+.5, 16, [[47,43,41][s-5], .72])
        continue
      }
      const hits = [s === 0 && i % 4 === 0 ? [i % 8 ? 57 : 49, .8]
        : [i >= 8 && i < 12 ? 51 : s === 7 ? 46 : 42, s % 2 ? .41 : .64]]
      if (s === 2 || s === 6) hits.push([38,.91])
      beat(0, s, 8, ...hits)
    }
    beat(1, 0, 4, [36,.91])
    beat(1, 2, 8)
    beat(1, 3, 8, [36,.91])
    beat(1, 4, 4, [36,.91])
    beat(1, 6, 4)
    return { ...bar, drumBeats }
  })
  return section('drums', '鼓组', notes.sort((a,b) => a.start - b.start), undefined, measures)
}
function section(kind, name, notes, tuning, measures = bars) {
  return { name, notes, volume: .78, visual: { kind, name, notes, tuning, bars: measures, capo: 0, duration: 40 } }
}

export const demo = {
  title: 'Midnight Drive',
  backing: [section('bass','电贝斯',bassLine(),bassTuning), groove()],
  tracks: [
    { name: '主音吉他', tuning, capo: 0, notes: lead(), bars, duration: 40 },
    { name: '节奏吉他', tuning, capo: 0, notes: rhythm(), bars, duration: 40 },
  ],
}
