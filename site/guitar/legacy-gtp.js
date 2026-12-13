import { model } from './vendor/alphaTab.js'

// GP1 and GP2 use the older .gtp layout, before variable track counts,
// separate master bars and the per-note flag bytes introduced in GP3.
// Format references: TuxGuitar GP1InputStream & GP2InputStream
// https://github.com/helge17/tuxguitar/tree/master/common/TuxGuitar-gtp/src/app/tuxguitar/io/gtp
export function readLegacy(bytes, version, settings) {
  const gp2 = version.startsWith('2.')
  const multi = gp2 || Number(version) >= 1.03
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 31
  const byte = () => data.getUint8(pos++)
  const int = () => { const value = data.getInt32(pos, true); pos += 4; return value }
  const skip = n => {
    if (n < 0 || pos + n > bytes.length) throw new RangeError()
    pos += n
  }
  function string(padded = true) {
    const width = padded ? byte() - 1 : 0
    const length = byte()
    const start = pos
    skip(width || length)
    const field = bytes.subarray(start, Math.min(pos, start + length))
    const charset = /[\u3400-\u9fff]{2}/.test(new TextDecoder('gbk').decode(field)) ? 'gbk' : 'windows-1252'
    return new TextDecoder(charset).decode(field)
  }

  const score = new model.Score()
  score.title = string()
  score.artist = string()
  string() // Author's notes
  const bpm = int()
  const swing = int() === 1
  const key = multi ? int() : 0
  for (let index = 0; index < (multi ? 8 : 1); index++) {
    const track = new model.Track()
    score.addTrack(track)
    track.ensureStaveCount(1)
    const staff = track.staves[0]
    staff.isPercussion = index === 7
    const count = Number(version) >= 1.02 ? int() : 6
    if (count < 0 || count > 8) throw new RangeError()
    staff.stringTuning.tunings = Array.from({ length: count }, int)
  }
  const bars = int()
  if (bars < 1 || bars > 4096 || bpm < 1 || bpm > 1000) throw new RangeError()
  for (const track of score.tracks) {
    track.playbackInfo.program = int()
    if (multi) {
      skip(4) // Fret count
      track.name = string()
      skip(17) // Solo flag and four mixer levels
      track.staves[0].capo = int()
    }
  }
  if (multi) skip(10)

  function bendAmount() {
    skip(6)
    const amount = Math.max(1, (byte() - 208) / 8)
    skip(1)
    return amount
  }

  function readBeat(beat, staff, master, previous) {
    skip(4)
    const exponent = data.getInt8(pos++)
    if (exponent < -2 || exponent > 5) throw new RangeError()
    beat.duration = 4 * 2 ** exponent
    const flags = byte()
    const extra = gp2 ? byte() : 0
    if (extra & 2) {
      const mix = byte()
      if (mix & 32) {
        const tempo = int()
        if (tempo > 0 && tempo <= 1000) master.tempoAutomations = [model.Automation.buildTempoAutomation(false, 0, tempo, 2)]
        skip(1)
      }
      for (const bit of [16, 8, 4, 2, 1]) if (mix & bit) skip(bit === 1 ? 1 : 2)
    }
    if (extra & 1) skip(2)
    beat.dots = flags & 16 ? 1 : 0
    if (flags & 32) {
      skip(1)
      beat.tupletNumerator = 3
      beat.tupletDenominator = 2
    }
    const effect = flags & 4 ? byte() : 0
    if (effect === 1 || effect === 2) beat.vibrato = effect
    beat.tap = effect === 5
    const bend = effect === 3 ? bendAmount() : 0
    if (flags & 2) {
      const diagram = Number(version) >= 1.04
      const chord = new model.Chord()
      chord.name = string(!diagram)
      if (diagram) {
        skip(1)
        if (int() < 12) skip(32)
        if (int()) skip(24)
      }
      beat.chordId = String(beat.id)
      staff.addChord(beat.chordId, chord)
    }
    if (flags & 1) beat.text = string(false)
    if (flags & 64) {
      for (const note of previous?.notes ?? []) {
        beat.addNote(Object.assign(new model.Note(), { string: note.string, fret: note.fret, isTieDestination: true }))
      }
    } else if (!(flags & 8)) {
      const strings = byte(), effects = byte(), grace = gp2 ? byte() : 0
      for (let i = 6; i >= 1; i--) {
        const mask = 1 << (i - 1)
        if (strings & mask) {
          const note = new model.Note()
          note.string = i
          const fret = byte()
          note.isDead = fret >= 100
          note.fret = note.isDead ? 0 : fret
          if (gp2) skip(1) // Velocity
          const fx = effects & mask ? byte() : 0
          if (fx === 1 || fx === 2) note.isHammerPullOrigin = true
          if (fx === 3 || fx === 4) note.slideOutType = model.SlideOutType.Shift
          const amount = fx === 5 || fx === 6 ? bendAmount() : bend
          if (amount) {
            note.addBendPoint(new model.BendPoint(0, 0))
            note.addBendPoint(new model.BendPoint(30, 2 * amount))
            note.addBendPoint(new model.BendPoint(60, 2 * amount))
          }
          if (i <= staff.tuning.length) beat.addNote(note)
        }
        if (grace & mask) skip(3)
      }
    }
  }

  const previous = []
  let endings = 0
  for (let index = 0; index < bars; index++) {
    const master = new model.MasterBar()
    master.timeSignatureNumerator = byte()
    master.timeSignatureDenominator = byte()
    if (!master.timeSignatureNumerator || !master.timeSignatureDenominator) throw new RangeError()
    if (swing) master.tripletFeel = model.TripletFeel.Triplet8th
    if (!index) master.tempoAutomations.push(model.Automation.buildTempoAutomation(false, 0, bpm, 2))
    skip(6)
    const counts = score.tracks.map(() => {
      skip(2)
      const count = byte()
      skip(9)
      return count <= 127 ? count : 0
    })
    skip(2)
    const flags = byte()
    if (flags & 1) { master.isRepeatStart = true; endings = 0 }
    if (flags & 2) master.repeatCount = 1 + byte()
    if (flags & 4) {
      master.alternateEndings = ((1 << Math.min(8, byte())) - 1) & ~endings
      endings |= master.alternateEndings
    }
    score.addMasterBar(master)
    for (const track of score.tracks) {
      const staff = track.staves[0]
      const bar = new model.Bar()
      bar.keySignature = Math.abs(key) <= 7 ? key : 0
      staff.addBar(bar)
      const voice = new model.Voice()
      bar.addVoice(voice)
      const count = counts[track.index]
      for (let i = 0; i < Math.max(count, 1); i++) {
        const beat = new model.Beat()
        voice.addBeat(beat)
        if (count) readBeat(beat, staff, master, previous[track.index])
        else beat.isEmpty = true
        previous[track.index] = beat
      }
    }
  }
  score.finish(settings)
  return score
}
