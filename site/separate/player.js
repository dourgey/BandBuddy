import { peaks, STEMS } from './audio.js'

export function clock(time) {
  const two = n => String(n).padStart(2, '0')
  return two(Math.floor(time / 60)) + ':' + two(Math.floor(time % 60))
}

function surface(canvas) {
  const ratio = window.devicePixelRatio || 1
  const w = canvas.clientWidth, h = canvas.clientHeight
  const ctx = canvas.getContext('2d')
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio)
    canvas.height = Math.round(h * ratio)
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, w, h)
  return { ctx, w, h }
}

// Decorative idle waveform. File and output players use actual sample peaks.
export function drawIdle(canvas) {
  const { ctx, w, h } = surface(canvas)
  const narrow = matchMedia('(max-width:720px)').matches
  const length = narrow ? w / 2 - 45 : Math.min(w * .35, w / 2 - 136)
  const levels = [
    4,11,7,6,13,25,36,21,13,5,8,11,16,24,38,63,51,23,12,6,4,9,19,41,32,24,19,31,39,34,42,
    51,48,57,73,94,81,69,58,51,35,22,33,65,52,31,24,38,52,62,46,39,23,17,22,33,44,31,23,
    14,11,6,5,9,18,10,8,14,18,27,22,35,28,17,14,8,5,6,4,5,3,2,3,2,3,1,2,1,.8,.7,.5,.4,.3
  ]
  const bars = Math.max(1, Math.min(levels.length, Math.round(length / 3)))
  const spacing = length / bars
  const color = ctx.createLinearGradient(0, 0, 0, h)
  color.addColorStop(0, '#b27b33')
  color.addColorStop(.5, '#fac469')
  color.addColorStop(1, '#b27b33')
  ctx.fillStyle = color
  for (let i = 0; i < bars; i++) {
    const x = (i + 1) * spacing
    const height = levels[Math.floor(i * levels.length / bars)] / 96 * h
    const thickness = Math.max(1.1, spacing * .32)
    ctx.fillRect(x, (h - height) / 2, thickness, height)
    ctx.fillRect(w - x - thickness, (h - height) / 2, thickness, height)
  }
}

function drawTrack(canvas, data, position, selected) {
  const { ctx, w, h } = surface(canvas)
  const n = Math.max(1, Math.floor(w / 4))
  for (let i = 0; i < n; i++) {
    let peak = 0
    for (let j = Math.floor(i * data.length / n); j < (i + 1) * data.length / n; j++) {
      peak = Math.max(peak, data[j])
    }
    ctx.fillStyle = i / n < position ? '#efbf71' : (selected ? '#b6a180' : '#787570')
    const height = Math.min(h, Math.max(2, h * Math.sqrt(peak)))
    ctx.fillRect(i * w / n, (h - height) / 2, 2.3, height)
  }
  if (position > 0) {
    ctx.fillStyle = '#f8ddae'
    ctx.fillRect(w * position - 1, 0, 2, h)
  }
}

// One playback clock for A/B switching. Decode a WAV only when selected.
export class Player {
  constructor(container, report) {
    this.container = container
    this.report = report
    this.rows = []
    this.offset = 0
    this.revision = 0
    this.observer = new ResizeObserver(() => this.render())
  }

  set(audio, tracks, name) {
    this.clear()
    this.duration = audio.duration
    this.add('原曲', { audio, levels: peaks(audio) })
    if (tracks) {
      for (const i of [0, 2, 1, 3]) this.add(STEMS[i], tracks[i], name)
    }
    this.render()
  }

  add(label, track, name) {
    const row = document.querySelector('#row').content.firstElementChild.cloneNode(true)
    const play = row.querySelector('button')
    const slider = row.querySelector('input')
    const canvas = row.querySelector('canvas')
    const time = row.querySelector('.time')
    const link = row.querySelector('a')
    const item = { label, track, play, slider, canvas, time }
    play.querySelector('span').textContent = label
    play.onclick = () => {
      if (this.active === item) this.stop()
      else this.start(item)
    }
    slider.max = this.duration
    slider.setAttribute('aria-label', label + '进度')
    slider.oninput = () => {
      const pos = Number(slider.value)
      const playing = this.active
      this.stop(pos)
      if (playing && pos < this.duration) this.start(item)
    }
    if (track.wav) {
      item.url = URL.createObjectURL(track.wav)
      link.href = item.url
      link.download = name + '-' + label + '.wav'
      link.setAttribute('aria-label', '下载' + label + ' WAV')
      link.hidden = false
    }
    this.container.append(row)
    this.rows.push(item)
    this.observer.observe(canvas)
  }

  async start(item) {
    this.stop()
    const revision = this.revision
    this.active = item
    if (this.offset >= this.duration) this.offset = 0
    this.render()
    try {
      this.context ??= new AudioContext()
      await this.context.resume()
      if (this.revision !== revision) return
      let buffer = item.track.audio
      if (!buffer && this.decoded?.item === item) buffer = this.decoded.buffer
      if (!buffer) {
        const bytes = await item.track.wav.arrayBuffer()
        if (this.revision !== revision) return
        buffer = await this.context.decodeAudioData(bytes)
        if (this.revision !== revision) return
        this.decoded = { item, buffer }
      }
      const source = this.context.createBufferSource()
      source.buffer = buffer
      source.connect(this.context.destination)
      this.started = this.context.currentTime - this.offset
      this.source = source
      source.onended = () => { if (this.source === source) this.stop(this.duration) }
      source.start(0, this.offset)
      this.render()
    } catch {
      if (this.revision !== revision) return
      this.stop()
      this.report('播放失败，请检查音频设置。')
    }
  }

  position() {
    return this.source ? Math.min(this.context.currentTime - this.started, this.duration) : this.offset
  }

  stop(at = this.position()) {
    this.revision++
    this.offset = at
    this.source?.stop()
    this.source?.disconnect()
    this.source = null
    this.active = null
    this.render()
  }

  render() {
    cancelAnimationFrame(this.frame)
    const at = this.position()
    for (const { slider, time, play, canvas, track, label } of this.rows) {
      const current = this.active?.play === play
      const title = (current ? '暂停' : '播放') + label
      if (play.getAttribute('aria-label') !== title) {
        play.setAttribute('aria-label', title)
        play.querySelector('use').setAttribute('href', current ? '#pause' : '#play')
      }
      slider.value = at
      const elapsed = clock(at)
      if (time.textContent !== elapsed) {
        time.textContent = elapsed
        slider.setAttribute('aria-valuetext', elapsed + ' / ' + clock(this.duration))
      }
      drawTrack(canvas, track.levels, at / this.duration, current)
    }
    if (this.source) this.frame = requestAnimationFrame(() => this.render())
  }

  clear() {
    this.observer.disconnect()
    for (const row of this.rows) if (row.url) URL.revokeObjectURL(row.url)
    this.rows = []
    this.decoded = null
    this.stop(0)
    this.container.replaceChildren()
  }
}
