export const standard = [64, 59, 55, 50, 45, 40]
export const modelFrets = { lp: 22, tele: 22, prs: 24, jem: 24, bass: 20 }
export const names = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B']
const degrees = ['1', '♭2', '2', '♭3', '3', '4', '♭5', '5', '♭6', '6', '♭7', '7']
const pc = n => ((Math.round(n) % 12) + 12) % 12
export const pitch = n => names[pc(n)]
export const octaveName = n => pitch(n) + (Math.floor(Math.round(n) / 12) - 1)
export const clamp = (v, min, max) => Math.max(min, Math.min(max, v))

export function upperBound(items, time) {
  let lo = 0, hi = items.length
  while (lo < hi) {
    const mid = (hi + lo) >> 1
    if (items[mid].start <= time) lo = mid + 1
    else hi = mid
  }
  return lo
}

export const progress = (n, t) => clamp((t - n.start) / Math.max(.001, n.end - n.start), 0, 1)
export function bendAt(note, t) {
  const points = note.bend
  const p = progress(note, t)
  const vibrato = note.vibrato ? .18 * Math.sin(34 * (t - note.start)) : 0
  if (!points?.length) return vibrato
  const i = points.findIndex(point => point.at >= p)
  if (i < 1) return points.at(i).semitones + vibrato
  const a = points[i - 1], b = points[i]
  return a.semitones + (b.semitones - a.semitones) * (p - a.at) / (b.at - a.at) + vibrato
}

export function fretAt(n, time) {
  if (n.slideTo == null) return n.fret
  const p = clamp((progress(n, time) - .4) / .6, 0, 1)
  return n.fret + (n.slideTo - n.fret) * p * p * (3 - 2 * p)
}

function rootOf(key) {
  const match = /^([A-G])([#♯b♭]?)/.exec(key)
  if (!match) return 0
  return pc(names.indexOf(match[1]) + ({ '♯': 1, '#': 1, '♭': -1, b: -1 }[match[2]] || 0))
}

const chords = {
  '': [0, 4, 7], m: [0, 3, 7], dim: [0, 3, 6], aug: [0, 4, 8],
  '7': [0, 4, 7, 10], m7: [0, 3, 7, 10], maj7: [0, 4, 7, 11],
  sus4: [0, 5, 7], sus2: [0, 2, 7], '5': [0, 7], '6': [0, 4, 7, 9],
  '9': [0, 2, 4, 7, 10], m9: [0, 2, 3, 7, 10], maj9: [0, 2, 4, 7, 11],
}

// Only infer a chord from actual simultaneous pitches. Do not invent a harmony
// for single-line passages or replace a chord symbol imported from the file.
function suggestChord(notes) {
  const onset = new Map()
  for (const n of notes) {
    if (n.dead) continue
    if (!onset.has(n.start)) onset.set(n.start, new Set())
    onset.get(n.start).add(pc(n.midi))
  }
  for (const pitches of onset.values()) {
    if (pitches.size < 3) continue
    for (const root of pitches) {
      for (const [suffix, intervals] of Object.entries(chords)) {
        if (intervals.length === pitches.size && intervals.every(i => pitches.has(pc(root + i)))) {
          return names[root] + suffix
        }
      }
    }
  }
  return ''
}

// Staff steps count lines and spaces down from the top line (F5).
// Use the same GM mapping for written hits, pads and the stick animation.
const drumMap = new Map()
function kit(keys, target, step, name, symbol = '●') {
  for (const key of keys) drumMap.set(key, { target, step, name, symbol })
}
kit([35, 36], 'Kick', 7, '底鼓')
kit([38, 39, 40], 'Snare', 3, '军鼓')
kit([37], 'Snare', 3, '边击', '×')
kit([42], 'Hat', -1, '闭镲', '×')
kit([44], 'Hat', 9, '脚踩镲', '×')
kit([46], 'Hat', -1, '开镲', '×')
kit([41], 'Floor', 6, '地嗵')
kit([43, 64, 66], 'Floor', 5, '地嗵')
kit([45, 47, 61, 63, 68], 'Low', 2, '中嗵')
kit([48, 50, 60, 62, 65, 67], 'High', 1, '高嗵')
kit([49, 55, 81], 'Crash', -2, '吊镲', '×')
kit([52, 57, 58], 'China', -2, '右吊镲', '×')
kit([51, 53, 56, 59, 80], 'Ride', 0, '叮叮镲', '×')
kit([54], 'Crash', 0, '铃鼓', '◆')
const percussion = { target: 'Snare', step: 3, name: '打击乐', symbol: '◆' }
export const drumKey = midi => drumMap.get(midi) ?? percussion

export function indexPerformance(part) {
  if (part.kind === 'drums') {
    const notes = part.notes.map(n => ({ ...n, ...drumKey(n.midi) }))
    const measures = part.bars.map(bar => ({ ...bar, notes: notesInBar(notes, bar) }))
    return { ...part, notes, measures }
  }
  if (part.tuning) return indexTrack(part)
  // A MIDI-only bass line has no fingering. Use the lowest feasible fret.
  const tuning = [43, 38, 33, 28]
  if (part.notes.some(n => n.midi < 28)) tuning.push(23)
  const notes = part.notes.map(n => {
    const index = tuning.findIndex(midi => midi <= n.midi)
    if (index < 0) return { ...n, string: tuning.length, fret: 0, dead: true }
    return { ...n, string: index + 1, fret: n.midi - tuning[index] }
  })
  return indexTrack({ ...part, notes, tuning, inferredFingering: true })
}

function notesInBar(notes, bar) {
  return notes.slice(upperBound(notes, bar.start - .00001), upperBound(notes, bar.end - .00001))
}

export function indexTrack(track) {
  const { tuning, notes, bars, capo } = track
  const strings = tuning.map(() => [])
  let lastFret = track.kind === 'bass' ? 20 : 22
  for (const n of notes) {
    strings[n.string - 1].push(n)
    lastFret = Math.max(lastFret, capo + n.fret, capo + (n.slideTo || 0))
  }
  const measures = bars.map(bar => {
    const section = notesInBar(notes, bar)
    const chord = bar.chord || suggestChord(section)
    return { ...bar, notes: section, chord, inferred: !bar.chord && !!chord }
  })
  const standardIntervals = tuning.length === 6 && tuning.every((p, i) => p - standard[i] === tuning[0] - standard[0])
  return { ...track, strings, measures, lastFret, standardIntervals }
}

export function activeAt(track, time) {
  const active = []
  if (track.kind === 'drums') {
    for (let i = upperBound(track.notes, time) - 1; i >= 0 && track.notes[i].start > time - .2; i--) active.push(track.notes[i])
    return active
  }
  for (const string of track.strings) {
    const i = upperBound(string, time) - 1
    if (i >= 0 && string[i].end > time) active.push(string[i])
  }
  return active
}

// Keep the current hand position steady until the phrase leaves the inner frets.
// The renderer damps changes in these targets instead of cutting to a new camera.
export function focusAt(track, active, time, width, previous) {
  const next = upperBound(track.notes, time)
  const lead = active.length ? active : [track.notes[next] || track.notes.at(-1)]
  const stops = lead.flatMap(n => [n.fret, n.slideTo ?? n.fret])
  const low = track.capo + Math.min(...stops)
  const high = track.capo + Math.max(...stops)
  const span = Math.min(track.lastFret, Math.max(width < 600 ? 4 : width < 850 ? 6 : 8, high - low + 1))
  if (previous && previous[1] - previous[0] === span &&
    low >= previous[0] + (previous[0] ? 1 : 0) && high <= previous[1] - (previous[1] === track.lastFret ? 0 : 1)) return previous
  // Preserve some room for upcoming higher frets, without pushing an open
  // string or the lower endpoint of a wide slide out of the frame.
  const start = clamp(Math.round((low + high) / 2) - Math.floor(span * .4),
    Math.max(0, high - span), Math.min(low, track.lastFret - span))
  return [start, start + span]
}

// Standard-tuning CAGED root anchors, in low-to-high fret order for C. The
// displayed shape is a nearby position, not a claim about the player's fingers.
function shapeAt(track, root, fret) {
  if (!track.standardIntervals) return null
  let closest
  for (const [shape, center] of Object.entries({ C: 1, A: 4, G: 6, E: 9, D: 11 })) {
    const base = pc(center + root - (track.tuning[0] - 64))
    for (let at = base - 12; at <= track.lastFret + 3; at += 12) {
      if (!closest || Math.abs(fret - at) < Math.abs(fret - closest.at)) closest = { shape, at }
    }
  }
  return closest
}

export function analysis(track, bar, key, overlay, anchor) {
  const tonic = key || bar.key || 'C'
  const minor = tonic.endsWith('m')
  const chord = /^([A-G][b#♯♭]?)([^/]*)/.exec(bar.chord)
  const chordNotes = chord && Object.hasOwn(chords, chord[2]) && chords[chord[2]]
  const useChord = overlay === 'chord' && !!chordNotes
  const root = rootOf(useChord ? chord[1] : tonic)
  const diatonic = minor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11]
  const pentatonic = minor ? [0, 3, 5, 7, 10] : [0, 2, 4, 7, 9]
  const shape = shapeAt(track, root, anchor)
  const intervals = useChord ? chordNotes : overlay === 'diatonic' ? diatonic : pentatonic
  const name = useChord ? bar.chord + ' 和弦音' :
    pitch(root) + (minor ? ' 小调' : ' 大调') + (overlay === 'diatonic' ? '音阶' : '五声音阶')
  return { name, root, intervals, shape, useChord, isShape: overlay === 'shape' && !!shape,
    degree: midi => degrees[pc(midi - root)], fallback: overlay === 'chord' && !useChord }
}

export function markersFor(track, focus, range, active, time, scale, mode, label, lastFret = track.lastFret) {
  const markers = []
  if (mode !== 'play' && range !== 'whole') {
    // The overview spans the actual instrument even if the song never visits
    // the high frets. Tab numbers remain relative to the capo.
    const [min, max] = focus
    const center = scale.isShape ? scale.shape.at : Math.round((min + max) / 2)
    const left = range === 'neck' ? track.capo : Math.max(track.capo, min, center - (scale.isShape ? 2 : 3))
    const right = range === 'neck' ? lastFret : Math.min(max, center + 2)
    track.tuning.forEach((open, i) => {
      for (let f = left; f <= right; f++) {
        const midi = open + f
        const deg = pc(midi - scale.root)
        if (scale.intervals.includes(deg)) {
          const marker = { string: i + 1, fret: f - track.capo, label: label(midi, f - track.capo), kind: deg ? 'scale' : 'root' }
          if (range === 'neck' && scale.isShape && Math.abs(f - center) > 2) marker.dim = true
          markers.push(marker)
        }
      }
    })
  }
  for (const n of active) {
    const midi = n.midi + fretAt(n, time) - n.fret + bendAt(n, time)
    markers.push({ string: n.string, fret: n.fret, kind: 'active', label: n.dead ? '×' : label(midi, fretAt(n, time)) })
  }
  return markers
}
