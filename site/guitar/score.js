import { Settings, importer, midi, model } from './vendor/alphaTab.js'
import { readLegacy } from './legacy-gtp.js'

const major = 'Cb Gb Db Ab Eb Bb F C G D A E B F# C#'.split(' ')
const minor = 'Abm Ebm Bbm Fm Cm Gm Dm Am Em Bm F#m C#m G#m D#m A#m'.split(' ')

function guitarStaff(track) {
  // GP can give a piano, bass or drum part the same default six-line tuning.
  // Prefer its actual General MIDI program. Some GP authors use a synth patch
  // for a guitar, in which case require both a guitar name and string data.
  const program = track.playbackInfo.program
  const name = track.name
  if (track.isPercussion || (program >= 32 && program <= 39) ||
    /bass|bajo|drums?|percussion|piano|keyboard|banjo|ukulele|贝斯|貝斯|低音吉他|贝司|钢琴|鼓|键盘|打击乐|尤克里里|ベース/i.test(name)) return
  if (!(program >= 24 && program <= 31) &&
    !(/guitar|\bgtr\b|吉他|吉它|結他|ギター/i.test(name) && program >= 80 && program <= 103)) return
  return track.staves.find(staff =>
    staff.tuning.length >= 6 && staff.tuning.length <= 8 &&
    staff.bars.some(bar => bar.voices.some(voice =>
      voice.beats.some(beat => beat.notes.some(note => note.isStringed)))))
}

function instrument(track) {
  if (track.isPercussion) return 'drums'
  const program = track.playbackInfo.program
  if (program >= 32 && program <= 39 ||
      /\bbass\b|bajo|贝斯|貝斯|低音吉他|贝司|ベース/i.test(track.name) &&
      track.staves.some(s => s.tuning.length >= 4 && s.tuning.length <= 6 && s.tuning.at(-1) <= 35)) return 'bass'
}

// A GP3-5 header does not declare its ANSI code page. Prefer GBK when
// there are consecutive double-byte characters in the saved title.
function binaryEncoding(bytes) {
  const length = Math.min(bytes[35] || 0, 255)
  const title = bytes.subarray(36, 36 + length)
  if (/[\u3400-\u9fff]/.test(new TextDecoder().decode(title))) return 'utf-8'
  if (/[\u3400-\u9fff]{2}/.test(new TextDecoder('gbk').decode(title))) return 'gbk'
  return 'windows-1252'
}

export function parseScore(bytes) {
  const header = new TextDecoder().decode(bytes.subarray(0, 31))
  const legacy = /FICHIER GUITARE? PRO v(1(?:\.0[0-4]?)?|2\.2[01])(?![.\d])/i.exec(header)
  const binary = /FICHIER GUITAR PRO v[345]\./i.test(header)
  if (!binary && !legacy && !/^(PK\x03\x04|BCFS|BCFZ)/.test(header)) {
    if (/FICHIER GUITARE? PRO/i.test(header)) {
      throw new Error('暂不支持这个版本的 .gtp，请用 Guitar Pro 将曲谱转换为 .gp 后重试。')
    }
    throw new Error('无法识别这份曲谱，请选择 Guitar Pro 文件。')
  }
  const settings = new Settings()
  if (binary) settings.importer.gp3To5encoding = binaryEncoding(bytes)
  let score
  try {
    score = legacy ? readLegacy(bytes, legacy[1], settings) : importer.ScoreLoader.loadScoreFromBytes(bytes, settings)
  } catch {
    throw new Error('曲谱读取失败，请检查文件是否完整，或用 Guitar Pro 另存为 .gp 后重试。')
  }
  const tracks = []
  for (const track of score.tracks) {
    const staff = guitarStaff(track)
    if (staff) tracks.push({ name: track.name.trim() || `吉他 ${track.index + 1}`, staff })
  }
  if (!tracks.length && !score.tracks.some(instrument)) throw new Error('没有找到可以展示的吉他、贝斯或鼓组轨道。')
  return { title: score.title, artist: score.artist, tracks, score }
}

// Count all generated events across the song without retaining a MIDI file.
class TimingFile extends midi.MidiFile {
  eventsSeen = 0
  addEvent() {
    if (++this.eventsSeen > 2_000_000) throw new Error('这份曲谱展开反复后过长，请分段导入。')
  }
}

// Capture backing notes before alphaTab splits them into MIDI on/off pairs.
// This preserves overlapping unisons and uses the same unshifted ticks as
// the guitar beat lookup, including grace notes before the opening downbeat.
class SongHandler extends midi.AlphaSynthMidiFileHandler {
  constructor(file, backing) {
    super(file)
    this.backing = backing
  }

  addNote(id, start, length, pitch, velocity, channel) {
    super.addNote(id, start, length, pitch, velocity, channel)
    const part = this.backing.get(id)
    if (!part || length <= 0 || velocity <= 0 || pitch < 0 || pitch > 127) return
    part.notes.push({
      start, end: start + length, midi: pitch, velocity: Math.min(1, velocity / 127),
      percussion: part.percussion
    })
  }

  addProgramChange(id, tick, channel, program) {
    super.addProgramChange(id, tick, channel, program)
    this.backing.get(id)?.programs.push({ tick, program })
  }
}

function playback(score, backing = new Map()) {
  const file = new TimingFile()
  const handler = new SongHandler(file, backing)
  const generator = new midi.MidiFileGenerator(score, new Settings(), handler)
  generator.generate()
  const lookup = generator.tickLookup
  const changes = []
  let tick = -handler.tickShift
  let time = 0
  let secondsPerTick = 60 / (file.division * (score.tempo || 120))
  for (const bar of lookup.masterBars) {
    for (const change of bar.tempoChanges) {
      if (change.tempo <= 0) continue
      time += (change.tick - tick) * secondsPerTick
      tick = change.tick
      secondsPerTick = 60 / (file.division * change.tempo)
      changes.push({ tick, time, secondsPerTick })
    }
  }
  if (!changes.length) throw new Error('曲谱没有可用的速度信息。')
  function seconds(position) {
    let left = 0, right = changes.length
    while (left + 1 < right) {
      const mid = (left + right) >>> 1
      if (changes[mid].tick <= position) left = mid
      else right = mid
    }
    const point = changes[left]
    return Math.max(0, point.time + (position - point.tick) * point.secondsPerTick)
  }
  return { lookup, seconds, division: file.division }
}

function technique(note) {
  if (note.isDead) return 'x'
  if (note.hasBend) return 'B'
  if (note.slideTarget || note.slideInType || note.slideOutType) return 'SL'
  if (note.hammerPullDestination) return note.fret < note.hammerPullDestination.fret ? 'H' : 'P'
  if (note.isPalmMute) return 'PM'
  if (note.isLeftHandTapped || note.beat.tap) return 'T'
  if (note.harmonicType) return note.harmonicType === model.HarmonicType.Natural ? 'NH' : 'AH'
  if (note.vibrato || note.beat.vibrato) return '~'
}

// Consecutive simile marks can refer to a bar that is itself a simile.
function sourceBar(bar) {
  while (bar.simileMark) {
    const source = bar.simileMark === model.SimileMark.Simple ? bar.previousBar : bar.previousBar?.previousBar
    if (!source) break
    bar = source
  }
  return bar
}

function collectBeats(staff, { lookup, seconds, division }) {
  const bars = [], beats = []
  for (const occurrence of lookup.masterBars) {
    const master = occurrence.masterBar
    const bar = staff.bars[master.index]
    const source = sourceBar(bar)
    const from = occurrence.start
    const to = occurrence.end
    const chords = []
    const drumBeats = staff.track.isPercussion ? [] : undefined
    for (const voice of source.voices) {
      if (voice.isEmpty) continue
      for (const beat of voice.beats) {
        const range = lookup.getRelativeBeatPlaybackRange(beat)
        const start = from + (range?.startTick ?? beat.playbackStart)
        const end = Math.min(to, from + (range?.endTick ?? beat.playbackStart + beat.playbackDuration))
        if (end <= start) continue
        if (beat.chord?.name) chords.push({ start: seconds(start), name: beat.chord.name })
        // Keep written values separate from the length of the sounding sample.
        // Repeats share the notation but have their own playback times.
        if (drumBeats) {
          drumBeats.push({
            start: seconds(start), offset: beat.displayStart / division, voice: voice.index,
            duration: beat.duration, dots: beat.dots, tuplet: beat.tupletNumerator,
            keys: beat.isRest ? [] : beat.notes.map(note => note.realValue)
          })
        } else beats.push({ beat, start, end, barLength: to - from })
      }
    }
    chords.sort((a, b) => a.start - b.start)
    bars.push({
      number: master.index + 1,
      drumBeats,
      start: bars.length ? seconds(from) : 0,
      end: seconds(to),
      bpm: occurrence.tempoChanges[0].tempo,
      tempos: occurrence.tempoChanges.map(change => ({ start: seconds(change.tick), bpm: change.tempo })),
      numerator: master.timeSignatureNumerator,
      denominator: master.timeSignatureDenominator,
      key: (bar.keySignatureType === model.KeySignatureType.Minor ? minor : major)[bar.keySignature + 7],
      chord: chords[0]?.name,
      chords
    })
  }
  beats.sort((a, b) => a.start - b.start)
  return { bars, beats }
}

function collectNotes(beats, tuning, seconds) {
  const notes = []
  const active = new Map()
  for (const { beat, start, end, barLength } of beats) {
    const voice = beat.voice.index
    for (const held of active.values()) {
      if (held.note.voice !== voice || !held.letRing) continue
      if (beat.isRest) held.letRing = false
      else held.note.end = Math.max(held.note.end, Math.min(end, held.limit))
    }
    for (const src of beat.notes) {
      if (!src.isStringed || src.string < 1 || src.string > tuning.length) continue
      const string = tuning.length + 1 - src.string
      const previous = active.get(string)
      const tied = src.isTieDestination && previous && previous.source === src.tieOrigin
      let note
      if (tied) {
        note = previous.note
        note.end = end
        note.tied = true
      } else {
        if (previous) previous.note.end = Math.min(previous.note.end, start)
        note = {
          start, end, voice, string,
          sourceId: src.id,
          fret: Math.max(0, src.fret),
          midi: src.realValue,
          technique: technique(src),
          dead: src.isDead,
          palmMute: src.isPalmMute,
          finger: src.leftHandFinger >= 0 ? src.leftHandFinger : undefined
        }
        if (src.isStaccato) note.end = (start + end) / 2
        notes.push(note)
      }
      if (src.slideTarget) note.slideTo = src.slideTarget.fret
      if (src.hammerPullDestination) note.hammerTo = src.hammerPullDestination.fret
      if (src.vibrato || beat.vibrato) note.vibrato = true
      if (src.hasBend) {
        note.bend ??= []
        for (const point of src.bendPoints) {
          const tick = start + (end - start) * point.offset / model.BendPoint.MaxPosition
          note.bend.push({ at: seconds(tick), semitones: point.value / 2 })
        }
      }
      active.set(string, { note, source: src, letRing: src.isLetRing, limit: start + barLength })
    }
  }
  for (const note of notes) {
    note.start = seconds(note.start)
    note.end = seconds(note.end)
    // Only normalize a bend after ties and same-string reattacks are resolved.
    if (note.bend && note.end > note.start) {
      for (const p of note.bend) p.at = Math.max(0, Math.min(1, (p.at - note.start) / (note.end - note.start)))
    }
  }
  return notes.filter(note => note.end > note.start)
}

function mixer(track) {
  const { volume, balance } = track.playbackInfo
  return {
    id: track.index,
    volume: Math.max(0, Math.min(1, volume / 15)),
    pan: Math.max(-1, Math.min(1, (balance - 8) / 8))
  }
}

function guitarTrack({ name, staff }, timing) {
  const { bars, beats } = collectBeats(staff, timing)
  const tuning = staff.tuning.map(pitch => pitch - staff.transpositionPitch)
  const notes = collectNotes(beats, tuning, timing.seconds)
  if (notes.length) return { ...mixer(staff.track), name, tuning, capo: staff.capo, duration: bars.at(-1).end, bars, notes }
}

export function buildTrack(track) {
  const result = guitarTrack(track, playback(track.staff.track.score))
  if (!result) throw new Error('这条吉他轨没有可播放的音符。')
  return result
}

function backingTrack({ track, notes, programs }, seconds) {
  // Voices and staves can emit notes and instrument changes out of order.
  programs.sort((a, b) => a.tick - b.tick)
  notes.sort((a, b) => a.start - b.start)
  let program = track.playbackInfo.program, index = 0
  for (const note of notes) {
    while (index < programs.length && programs[index].tick <= note.start) program = programs[index++].program
    note.program = Math.max(0, Math.min(127, program))
    note.start = seconds(note.start)
    note.end = seconds(note.end)
  }
  return { ...mixer(track), name: track.name.trim() || `音轨 ${track.index + 1}`, notes }
}

export function buildSong({ title, tracks, score }) {
  const guitars = new Set(tracks.map(t => t.staff.track.index))
  const parts = new Map()
  for (const track of score.tracks) {
    if (!guitars.has(track.index)) {
      parts.set(track.index, { track, percussion: track.isPercussion, programs: [], notes: [] })
    }
  }
  const timing = playback(score, parts)
  const playable = tracks.map(track => guitarTrack(track, timing)).filter(Boolean)
  const backing = []
  for (const part of parts.values()) {
    if (!part.notes.length) continue
    const sound = backingTrack(part, timing.seconds)
    const kind = instrument(part.track)
    // Keep GM playback intact. Bass positions come from the written part,
    // whereas drums use the playback notes (including rolls and repetitions).
    if (kind) {
      const staff = part.track.staves.find(s => s.tuning.length >= 4 && s.tuning.length <= 6) ?? part.track.staves[0]
      const tab = kind === 'bass' && staff.tuning.length ? guitarTrack({ name: sound.name, staff }, timing) : null
      const bars = tab?.bars ?? collectBeats(staff, timing).bars
      sound.visual = { kind, name: sound.name, bars, duration: bars.at(-1).end, capo: tab?.capo || 0,
        tuning: tab?.tuning, notes: tab?.notes ?? sound.notes }
    }
    backing.push(sound)
  }
  if (!playable.length && !backing.some(part => part.visual)) throw new Error('吉他、贝斯和鼓组轨道均没有可播放的音符。')
  return { title, tracks: playable, backing }
}
