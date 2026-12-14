import { indexPerformance, activeAt, upperBound, bendAt, fretAt, clamp } from './music.js'

// A short noise burst travels around a lossy delay line. A fractional delay
// compensates for the half-sample low-pass filter so each string stays in tune.
function pluck(context, midi, string) {
  const rate = context.sampleRate
  const samples = rate / (440 * 2 ** ((midi - 69) / 12))
  const delay = Math.max(2, samples - .5)
  const size = Math.floor(delay)
  const frac = delay - size
  const buffer = context.createBuffer(1, rate * 5, rate)
  const wave = buffer.getChannelData(0)
  let dc = 0
  for (let i = 0; i <= size; i++) {
    const t = i / size
    wave[i] = (Math.random() - .5) * .46 + Math.sin(t * 2 * Math.PI) * .35 +
      Math.sin(t * 4 * Math.PI) * (.12 + string * .015) + Math.sin(t * 6 * Math.PI) * .16
    dc += wave[i]
  }
  for (let i = 0; i <= size; i++) wave[i] -= dc / (size + 1)
  const damping = Math.exp(-samples / rate * 1.4)
  for (let i = size + 2; i < wave.length; i++) {
    const k = i - size
    wave[i] = damping * .5 * (wave[k] * (1 - frac) + wave[k - 1] + wave[k - 2] * frac)
  }
  return buffer
}

// One distortion circuit per guitar. Sharing the nonlinear stage between
// instruments would also distort the drums and modulate one guitar with another.
const curve = Float32Array.from({ length: 4097 }, (_, i) => Math.tanh(2.8 * (i / 2048 - 1)))

class GuitarAmp {
  constructor(ctx, destination, distortion) {
    const input = this.input = ctx.createGain()
    const dry = this.dry = ctx.createGain()
    const drive = this.drive = ctx.createGain()
    const wet = this.wet = ctx.createGain()
    const bassCut = ctx.createBiquadFilter()
    bassCut.type = 'highpass'
    bassCut.frequency.value = 72
    bassCut.Q.value = .65
    const mids = ctx.createBiquadFilter()
    mids.type = 'peaking'
    mids.frequency.value = 1050
    mids.Q.value = .7
    mids.gain.value = 3.5
    const clip = ctx.createWaveShaper()
    clip.curve = curve
    clip.oversample = '4x'
    const cabinet = ctx.createBiquadFilter()
    cabinet.frequency.value = 3700
    cabinet.Q.value = .65
    const lowpass = ctx.createBiquadFilter()
    lowpass.frequency.value = 4200
    input.connect(dry).connect(lowpass)
    input.connect(bassCut).connect(mids).connect(drive).connect(clip).connect(cabinet).connect(wet).connect(lowpass)
    lowpass.connect(destination)
    this.setDistortion(distortion, false)
  }

  setDistortion(d, smooth = true) {
    const mix = 1 - (1 - d) ** 2
    const now = this.input.context.currentTime
    const gain = (node, value) => {
      if (smooth) node.gain.setTargetAtTime(value, now, .012)
      else node.gain.value = value
    }
    // Crossfade from unity clean gain and compensate as the preamp saturates.
    gain(this.dry, 1 - mix)
    gain(this.drive, 16 ** d)
    gain(this.wet, mix * (.195 + .24 * (1 - d) ** 4))
  }
}

function pitchCurve(source, note, start, when, length, speed) {
  if (!note.bend && !note.vibrato && note.slideTo == null) return
  source.detune.cancelScheduledValues(when)
  const points = Math.min(2048, Math.ceil(length * 90))
  for (let i = 0; i <= points; i++) {
    const elapsed = length * i / points
    const t = start + elapsed * speed
    const cents = 100 * (bendAt(note, t) + fretAt(note, t) - note.fret)
    if (i === 0) source.detune.setValueAtTime(cents, when)
    else source.detune.linearRampToValueAtTime(cents, when + elapsed)
  }
}

export class Player {
  time = 0
  playing = false
  speed = 1
  volume = .8
  parts = []
  voices = new Set()
  samples = new Map()

  load(guitars, backing = []) {
    this.pause()
    for (const part of this.parts) part.channel?.disconnect()
    this.guitars = guitars.map(track => ({ track, guitar: true, distortion: 0 }))
    this.parts = this.guitars.concat(backing.map(track => ({
      track, guitar: false, visual: track.visual && indexPerformance(track.visual),
      longest: track.notes.reduce((max, n) => Math.max(max, n.end - n.start), 0),
    })))
    this.visible = this.parts.filter(p => p.guitar || p.visual)
    this.selected = this.visible[0]
    this.ensemble = false
    this.loop = null
    this.time = 0
  }

  get track() { return this.selected.visual ?? this.selected.track }
  get distortion() { return this.selected.distortion ?? 0 }
  get activeParts() { return this.ensemble ? this.parts : [this.selected] }

  select(index) {
    if (this.selected === this.visible[index]) return
    this.tick()
    this.selected = this.visible[index]
    // In ensemble mode only the fretboard and the edit target change.
    if (this.playing && this.origin != null && !this.ensemble) this.restart()
  }

  async prepareBacking() {
    if (this.playSample || this.parts.length === this.guitars.length) return
    this.connect()
    this.bank ??= import('./backing.js').then(m => m.loadBacking(this.context))
    try { this.playSample = await this.bank }
    catch (error) { this.bank = null; throw error }
  }

  setEnsemble(all) {
    if (all === this.ensemble) return
    this.tick()
    this.ensemble = all
    if (!this.playing || this.origin == null) return
    this.updateMix()
    if (all) {
      for (const part of this.parts) if (part !== this.selected) this.startPart(part)
      this.schedule()
    } else {
      for (const voice of this.voices) if (voice.part !== this.selected) this.stopVoice(voice)
    }
  }

  setDistortion(value) {
    if (!this.selected.guitar) return
    this.selected.distortion = clamp(value, 0, 1)
    this.selected.amp?.setDistortion(this.selected.distortion)
  }

  connect() {
    if (this.context) return
    const ctx = this.context = new AudioContext()
    const out = this.out = ctx.createGain()
    const compressor = this.master = ctx.createDynamicsCompressor()
    compressor.threshold.value = -18
    compressor.ratio.value = 4
    compressor.connect(out).connect(ctx.destination)
    out.gain.value = this.volume ** 1.4
  }

  updateMix() {
    const ctx = this.context
    const headroom = Math.min(8, this.activeParts.length) ** -.32
    for (const part of this.activeParts) {
      const { volume = 1, pan = 0 } = part.track
      const level = this.ensemble ? headroom * volume : 1
      if (!part.channel) {
        const channel = part.channel = ctx.createGain()
        channel.gain.value = level
        if (pan) {
          const panner = ctx.createStereoPanner()
          panner.pan.value = pan
          channel.connect(panner).connect(this.master)
        } else channel.connect(this.master)
        if (part.guitar) part.amp = new GuitarAmp(ctx, channel, part.distortion)
      } else part.channel.gain.setTargetAtTime(level, ctx.currentTime, .012)
    }
  }

  setVolume(value) {
    this.volume = value
    this.out?.gain.setTargetAtTime(value ** 1.4, this.context.currentTime, .009)
  }

  async play() {
    this.connect()
    this.playing = true
    try {
      await this.context.resume()
      if (!this.selected.guitar) await this.prepareBacking()
      if (!this.playing) return
      if (this.time >= this.track.duration || (this.loop && (this.time >= this.loop.end || this.time < this.loop.start))) {
        this.time = this.loop?.start || 0
      }
      this.restart()
      clearInterval(this.timer)
      this.timer = setInterval(() => this.schedule(), 45)
    } catch (error) {
      this.pause()
      throw error
    }
  }

  stopVoice(voice) {
    const now = this.context.currentTime
    if (voice.when > now) voice.source.stop(now)
    else {
      voice.envelope.gain.cancelScheduledValues(now)
      voice.envelope.gain.setTargetAtTime(.0001, now, .003)
      voice.source.stop(now + .016)
    }
    this.voices.delete(voice)
  }

  pause() {
    this.playing = false
    this.origin = null
    clearInterval(this.timer)
    for (const voice of this.voices) this.stopVoice(voice)
  }

  seek(time) {
    this.time = clamp(time, 0, this.track.duration)
    if (this.loop && (this.time < this.loop.start || this.time >= this.loop.end)) this.loop = null
    if (this.playing && this.origin != null) this.restart()
  }

  setSpeed(speed) {
    this.tick()
    this.speed = speed
    if (!this.playing || this.origin == null) return
    // Anchor the clock to the current score position. Only replace future
    // attacks. A sustained note keeps its original sample and phase.
    const now = this.context.currentTime
    this.origin = now - this.time / speed
    for (const voice of this.voices) {
      if (voice.when > now) this.stopVoice(voice)
      else if (voice.retime && voice.note.end > this.time) {
        const end = Math.min(voice.note.end, this.loop?.end ?? this.track.duration)
        voice.retime(now + (end - this.time) / speed)
      }
    }
    for (const part of this.activeParts) part.next = upperBound(part.track.notes, this.time)
    this.schedule()
  }

  restart() {
    for (const voice of this.voices) this.stopVoice(voice)
    this.updateMix()
    this.origin = this.context.currentTime - this.time / this.speed
    for (const part of this.activeParts) this.startPart(part)
    this.schedule()
  }

  startPart(part) {
    const { notes } = part.track
    part.next = upperBound(notes, this.time)
    if (part.guitar) {
      for (const note of activeAt(part.track, this.time)) this.sound(part, note, this.time)
    } else {
      // Include held keyboard and bass voices on a seek, but don't replay
      // percussion hits that have already passed.
      for (let i = part.next - 1; i >= 0 && notes[i].start >= this.time - part.longest; i--) {
        const n = notes[i]
        if (n.end > this.time && (!n.percussion || n.start === this.time)) this.sound(part, n, this.time)
      }
    }
  }

  schedule() {
    if (!this.playing || this.origin == null) return
    const end = this.loop?.end ?? this.track.duration
    const now = (this.context.currentTime - this.origin) * this.speed
    const until = Math.min(end, now + .25 * this.speed)
    for (const part of this.activeParts) {
      const { notes } = part.track
      while (part.next < notes.length && notes[part.next].start < until) {
        const note = notes[part.next++]
        if (note.end > now) this.sound(part, note, Math.max(now, note.start))
      }
    }
  }

  sound(part, n, start) {
    const when = Math.max(this.context.currentTime, this.origin + start / this.speed)
    const end = Math.min(n.end, this.loop?.end ?? this.track.duration)
    const length = (end - start) / this.speed
    if (length <= 0) return
    const voice = part.guitar
      ? this.guitarSound(part.amp.input, n, start, when, length)
      : this.playSample(n, part.channel, when, length, (start - n.start) / this.speed)
    if (!voice) return
    Object.assign(voice, { part, note: n, when })
    voice.source.onended = () => this.voices.delete(voice)
    this.voices.add(voice)
  }

  guitarSound(destination, n, start, when, length) {
    const ctx = this.context
    const source = ctx.createBufferSource()
    const envelope = ctx.createGain()
    const key = n.string + '/' + n.midi
    if (!this.samples.has(key)) {
      if (this.samples.size >= 48) this.samples.delete(this.samples.keys().next().value)
      this.samples.set(key, pluck(ctx, n.midi, n.string))
    }
    source.buffer = this.samples.get(key)
    const maxEnd = when + (n.dead ? .06 : n.palmMute ? .17 : 30)
    const level = n.dead ? .22 : .64
    const attack = when + Math.min(.004, length * .3)
    envelope.gain.setValueAtTime(.0001, when)
    envelope.gain.linearRampToValueAtTime(level, attack)
    source.connect(envelope).connect(destination)
    source.start(when)
    let releaseAt = Infinity
    const finish = (end, from, position) => {
      end = Math.min(end, maxEnd)
      if (from >= releaseAt || from >= end) return
      pitchCurve(source, n, position, from, end - from, this.speed)
      envelope.gain.cancelScheduledValues(Math.max(attack + .00001, from))
      releaseAt = Math.max(attack, end - Math.min(.04, (end - from) * .45))
      envelope.gain.setValueAtTime(level, releaseAt)
      envelope.gain.exponentialRampToValueAtTime(.0001, end)
      source.stop(end + .01)
    }
    finish(when + length, when, start)
    return { source, envelope, retime: end => finish(end, ctx.currentTime, this.time) }
  }

  tick() {
    if (!this.playing || this.context.state !== 'running' || this.origin == null) return
    this.time = Math.max(this.time, (this.context.currentTime - this.origin) * this.speed)
    if (this.loop && this.time >= this.loop.end) {
      this.time = this.loop.start
      this.restart()
    } else if (this.time >= this.track.duration) {
      this.time = this.track.duration
      this.pause()
    }
  }
}
