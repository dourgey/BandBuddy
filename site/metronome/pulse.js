// The audio thread owns the clock. A fractional frame remainder is carried
// across both render blocks and beats, including while the UI is busy.
function voice(type, accent) {
  const block = new Float32Array(Math.round(sampleRate * .14))
  const hz = { wood: 735, click: 1250, beep: 660 }[type] * (accent ? 1.5 : 1)
  for (let i = 0; i < block.length; i++) {
    const t = i / sampleRate
    const phase = 2 * Math.PI * hz * t
    const attack = 1 - Math.exp(-t * 4900)
    let wave
    if (type === 'wood') {
      wave = Math.sin(phase + .8 * attack) * Math.exp(-48 * t)
        + .48 * Math.sin(phase * 2.71) * Math.exp(-105 * t)
        + .22 * Math.sin(phase * 4.19) * Math.exp(-280 * t)
    } else if (type === 'click') {
      wave = (Math.sin(phase) + .77 * Math.sin(phase * 1.47) + .5 * Math.sin(phase * 3.81)) * Math.exp(-135 * t)
    } else {
      wave = .84 * Math.sin(phase) * Math.exp(-32 * t)
    }
    block[i] = wave * attack * (accent ? .55 : .36) * Math.min(1, (block.length - i) / 100)
  }
  return block
}

class Pulse extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.bank = {}
    for (const sound of ['wood', 'click', 'beep']) {
      this.bank[sound] = [voice(sound, false), voice(sound, true)]
    }
    this.running = false
    this.configure(processorOptions)
    this.port.onmessage = ({ data }) => this.configure(data)
  }

  configure(data) {
    const interval = sampleRate * 60 / data.bpm
    if (!this.running || data.run !== this.run) {
      this.remaining = 0
      this.beat = 0
      this.active = null
    } else {
      this.remaining *= interval / this.interval
      if (this.meter !== data.meter) this.beat = 0
    }
    this.interval = interval
    this.running = data.running
    this.run = data.run
    this.meter = data.meter
    this.accents = data.accents
    this.sound = data.sound
  }

  process(inputs, outputs) {
    if (!this.running) return true
    const samples = outputs[0][0]
    for (let i = 0; i < samples.length; i++) {
      if (this.remaining <= 0) {
        this.active = this.bank[this.sound][Number(this.accents[this.beat])]
        this.offset = 0
        this.port.postMessage({ beat: this.beat, run: this.run, at: currentTime + i / sampleRate })
        this.beat = (this.beat + 1) % this.accents.length
        this.remaining += this.interval
      }
      if (this.offset < this.active.length) samples[i] = this.active[this.offset++]
      this.remaining--
    }
    return true
  }
}

registerProcessor('bandbuddy-pulse', Pulse)
