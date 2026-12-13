import { RATE, WINDOW } from './dsp.js'

export const STEMS = ['人声', '贝斯', '鼓', '其他乐器']
export const HOP = WINDOW / 2
const PEAKS = 1200
const fade = Float32Array.from({ length: HOP }, (_, i) => {
  const hamming = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / WINDOW)
  return hamming / 1.08 // sum of two periodic Hamming windows, 50% overlap
})

export function peaks(audio) {
  const levels = new Float32Array(PEAKS)
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const data = audio.getChannelData(c)
    for (let i = 0; i < data.length; i++) {
      const bin = Math.floor(i * PEAKS / data.length)
      levels[bin] = Math.max(levels[bin], Math.abs(data[i]))
    }
  }
  return levels
}

export function blockAt(channels, offset) {
  return channels.map(channel => {
    const data = channel.subarray(offset, offset + WINDOW)
    if (data.length === WINDOW) return data
    const padded = new Float32Array(WINDOW)
    padded.set(data)
    return padded
  })
}

function header(length) {
  const buffer = new ArrayBuffer(44)
  const bytes = new DataView(buffer)
  const text = (offset, s) => {
    for (let i = 0; i < s.length; i++) bytes.setUint8(offset + i, s.charCodeAt(i))
  }
  text(0, 'RIFF')
  bytes.setUint32(4, 36 + length * 4, true)
  text(8, 'WAVEfmt ')
  bytes.setUint32(16, 16, true)
  bytes.setUint16(20, 1, true)
  bytes.setUint16(22, 2, true)
  bytes.setUint32(24, RATE, true)
  bytes.setUint32(28, RATE * 4, true)
  bytes.setUint16(32, 4, true)
  bytes.setUint16(34, 16, true)
  text(36, 'data')
  bytes.setUint32(40, length * 4, true)
  return buffer
}

// Keep only the pending half-window in floats. Finished PCM blocks become
// immutable Blob parts instead of keeping four full float tracks in memory.
export class Track {
  constructor(length) {
    this.length = length
    this.parts = [header(length)]
    this.levels = new Float32Array(PEAKS)
  }

  append(channels, offset, last) {
    const frames = last ? this.length - offset : HOP
    const pcm = new DataView(new ArrayBuffer(frames * 4))
    for (let i = 0; i < frames; i++) {
      const bin = Math.floor((offset + i) * PEAKS / this.length)
      for (let c = 0; c < 2; c++) {
        let sample = channels[c][i]
        if (this.tail && i < HOP) sample = this.tail[c][i] * (1 - fade[i]) + sample * fade[i]
        if (!Number.isFinite(sample)) throw new Error('分离失败，请重试。')
        this.levels[bin] = Math.max(this.levels[bin], Math.abs(sample))
        pcm.setInt16(4 * i + 2 * c, Math.min(32767, Math.max(-32768, Math.round(sample * 32768))), true)
      }
    }
    this.parts.push(new Blob([pcm]))
    this.tail = last ? null : channels.map(channel => channel.slice(HOP))
  }

  finish() {
    return { wav: new Blob(this.parts, { type: 'audio/wav' }), levels: this.levels }
  }
}
