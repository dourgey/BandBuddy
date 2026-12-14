import { clamp, pitch, bendAt, fretAt, progress } from './music.js'

const gold = '#ffd36a', white = '#fff9ed', mint = '#91dfd3'
const font = (size, weight = 500) => weight + ' ' + size + 'px system-ui, "Microsoft YaHei", sans-serif'

function readScoreColors() {
  const style = getComputedStyle(document.documentElement)
  const color = name => style.getPropertyValue(name).trim()
  return {
    accent: color('--accent'), accentInk: color('--accent-ink'), text: color('--fg'),
    muted: color('--muted'), guide: color('--mint'), line: color('--line'),
    background: color('--notation'), staff: color('--staff'), preview: color('--note-preview'),
  }
}

let scoreColors = readScoreColors()
document.addEventListener('bandbuddy-theme-change', () => { scoreColors = readScoreColors() })

function prepare(canvas) {
  const ratio = Math.min(devicePixelRatio, 2)
  const w = canvas.clientWidth, h = canvas.clientHeight
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio)
    canvas.height = Math.round(h * ratio)
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineCap = 'round'
  return { ctx, w, h }
}

function line(ctx, color, width, x1, y1, x2, y2) {
  ctx.beginPath()
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()
}

function dot(ctx, x, y, radius, color, edge) {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, Math.PI * 2)
  ctx.fillStyle = color
  ctx.fill()
  if (edge) {
    ctx.strokeStyle = edge
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
}

function arc(ctx, x, y, dx, dy, color, arrow = false) {
  ctx.strokeStyle = color
  ctx.lineWidth = arrow ? 1.9 : 1.2
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.quadraticCurveTo(x + dx / 2, y - dy, x + dx, y - 2)
  ctx.stroke()
  if (arrow) {
    line(ctx, color, 2, x + dx - 6, y - 3, x + dx, y - 2)
    line(ctx, color, 2, x + dx - 2, y - 8, x + dx, y - 2)
  }
}

export function drawCurve(canvas, note, time) {
  const { ctx, w, h } = prepare(canvas)
  if (w < 10) return
  const { accent, background, staff } = scoreColors
  const y = n => h * .8 - n * h * .6
  const x = p => 5 + (w - 10) * p
  const p = progress(note, time)
  const delta = t => bendAt(note, t) + fretAt(note, t) - note.fret
  const samples = Array.from({ length: 65 }, (_, i) => delta(note.start + (note.end - note.start) * i / 64))
  const low = Math.min(0, ...samples)
  const span = Math.max(.5, Math.max(...samples) - low)
  const height = n => y((n - low) / span)
  ctx.setLineDash([3, 4])
  line(ctx, staff, 1, x(0), height(0), x(1), height(0))
  ctx.setLineDash([])
  ctx.beginPath()
  samples.forEach((n, i) => ctx.lineTo(x(i / 64), height(n)))
  ctx.strokeStyle = accent
  ctx.lineWidth = 2
  ctx.stroke()
  dot(ctx, x(1), height(samples.at(-1)), 3.4, background, accent)
  ctx.shadowColor = accent
  ctx.shadowBlur = 6
  dot(ctx, x(p), height(delta(time)), 3.5, accent)
  ctx.shadowBlur = 0
}

export function createGrid(canvas) {
  let offset, span, previous = 0
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  return frame => {
    const { ctx, w, h } = prepare(canvas)
    const { track, active, markers, range, focus, time, playing } = frame
    const [first, last] = range === 'focus' ? focus : [0, frame.lastFret]
    const now = performance.now()
    const ease = reduced.matches ? 1 : 1 - Math.exp(-Math.min(50, now - previous) / 100)
    previous = now
    const count = last - first + 1
    offset = offset == null ? first : offset + (first - offset) * ease
    span = span == null ? count : span + (count - span) * ease
    const gutter = clamp(w * .043, 30, 62), right = w - gutter * .32
    const step = (right - gutter) / span
    const top = h * .22, space = (h * .67) / (track.tuning.length - 1)
    const x = f => gutter + (f + .5 - offset) * step
    const row = s => top + (s - 1) * space
    const r = Math.min(space * .435, step * .41, 21)
    const size = clamp(h * .078, 12, 23)
    ctx.font = font(size)
    track.tuning.forEach((open, i) => {
      ctx.fillStyle = white
      ctx.fillText(pitch(open), gutter / 2, row(i + 1), gutter - 4)
    })
    ctx.save()
    ctx.beginPath()
    ctx.rect(gutter - 2, 0, right - gutter + 4, h)
    ctx.clip()
    for (let f = 0; f <= frame.lastFret; f++) {
      const cx = x(f)
      if (cx < gutter - step || cx > right + step) continue
      const highlight = [3, 5, 7, 9, 0].includes(f % 12)
      if (highlight || step > 24) {
        ctx.fillStyle = highlight ? white : '#c4b39b'
        ctx.fillText(f, cx, h * .075, step * .86)
      }
      if (highlight && f) {
        for (const frac of (f % 12 ? [.5] : [.3, .7])) {
          dot(ctx, cx, top + frac * space * (track.tuning.length - 1), Math.min(5, step * .14), '#655648')
        }
      }
      const edge = cx + step / 2
      line(ctx, f === track.capo ? '#f1e3c5' : '#7d6b56', f === track.capo ? 4 : 1.4, edge, top - space * .38, edge, h * .89 + space * .38)
    }
    const pull = n => clamp(frame.bend(n) * (n.string <= 3 ? 1 : -1) * .36, -1.4, 1.4) * space
    for (let string = 1; string <= track.tuning.length; string++) {
      const note = active.find(n => n.string === string)
      const start = note && x(track.capo + frame.fret(note))
      const age = note && time - note.start
      ctx.beginPath()
      for (let j = 0; j <= 180; j++) {
        const px = gutter + (right - gutter) * j / 180
        let y = row(string)
        if (note) {
          const u = (px - start) / Math.max(1, right - start)
          y += pull(note) * (u > 0 ? 1 - u : (px - gutter) / Math.max(1, start - gutter))
          if (playing && u > 0) y += 3.5 * Math.sin(42 * age) * Math.sin(u * Math.PI) * Math.exp(-3 * age)
        }
        ctx.lineTo(px, y)
      }
      ctx.strokeStyle = note ? gold : '#c3b198'
      ctx.lineWidth = (note ? 1.4 : .75) + string * .18
      ctx.stroke()
    }
    const marker = (cx, cy, label, kind) => {
      const on = kind === 'active', root = kind === 'root'
      const edge = on ? '#fff5bf' : root || kind === 'target' ? gold : mint
      ctx.shadowBlur = on ? 18 : 0
      ctx.shadowColor = '#ffb721'
      dot(ctx, cx, cy, r, on ? gold : root ? '#58371e' : '#0c2530', edge)
      ctx.shadowBlur = 0
      if (r < 6.5 && !on && range !== 'neck') return
      ctx.font = font(Math.max(9, r * 1.2), 600)
      ctx.fillStyle = on ? '#0a1016' : edge
      ctx.fillText(label, cx, cy, r * 1.8)
    }
    for (const m of markers) {
      const on = m.kind === 'active'
      const note = on && active.find(n => n.string === m.string)
      const cx = x(track.capo + (on ? frame.fret(note) : m.fret))
      const cy = row(m.string) + (on ? pull(note) : 0)
      if (!on && active.some(n => Math.hypot(x(track.capo + frame.fret(n)) - cx, row(n.string) + pull(n) - cy) < 2 * r)) continue
      if (note?.bend?.length && range === 'focus') {
        const peak = Math.max(...note.bend.map(p => p.semitones))
        if (peak * step > 3 * r && cx + peak * step < right) {
          arc(ctx, cx, cy, peak * step - r - 3, 1.3 * r, gold, true)
          marker(cx + peak * step, cy, frame.label(note.midi + peak, m.fret + peak), 'target')
        }
      }
      if (m.dim) ctx.globalAlpha = .62
      marker(cx, cy, m.label, m.kind)
      if (m.dim) ctx.globalAlpha = 1
    }
    ctx.restore()
  }
}

export function drumPads(canvas, { active, time }) {
  const { ctx, w, h } = prepare(canvas)
  const r = Math.min(w / 10.6, h / 5.65)
  const top = h / 2
  const pad = (dx, dy, size, label, target, cymbal) => {
    const x = w / 2 + r * dx, y = top + r * dy
    const strike = active.find(n => n.target === target)
    const amount = strike ? Math.max(.25, 1 - (time - strike.start) / .16) : 0
    const radius = size * r
    ctx.save()
    ctx.shadowBlur = amount * 25
    ctx.shadowColor = gold
    dot(ctx, x, y, radius, amount ? gold : cymbal ? '#473721' : '#23292e', cymbal ? gold : mint)
    ctx.shadowBlur = 0
    line(ctx, amount ? '#926210' : '#ffffff25', 1, x-radius*.61,y+radius*.45,x+radius*.61,y+radius*.45)
    ctx.font = font(clamp(radius * .42, 9, 18), 600)
    ctx.fillStyle = amount ? '#18100d' : white
    ctx.fillText(label, x, y, radius * 1.65)
    ctx.restore()
  }
  pad(-3.61,.14,1,'踩镲','Hat',true)
  pad(-2.75,-1.78,.83,'吊镲','Crash',true)
  pad(-.97,-1.2,.86,'高嗵','High')
  pad(1,-1.2,.87,'中嗵','Low')
  pad(2.76,-1.8,.8,'吊镲','China',true)
  pad(3.93,-.28,.94,'叮叮镲','Ride',true)
  pad(-1.9,1.28,1.05,'军鼓','Snare')
  pad(.32,1.07,.91,'底鼓','Kick')
  pad(2.54,1.54,1.06,'地嗵','Floor')
}

function tabRows(measures, first, last, capacity) {
  // Pack in playback order once per layout. Both bars point to the same
  // row, so seeking and advancing always agree with the previous preview.
  const rows = []
  const fits = bar => new Set(bar.notes.map(n => n.start)).size <= capacity
  for (let i = first; i <= last; i++) {
    const pair = capacity > 0 && i < last && fits(measures[i]) && fits(measures[i + 1])
    const row = { start: i, count: pair ? 2 : 1 }
    rows[i] = row
    if (pair) rows[++i] = row
  }
  return rows
}

export function createTab(canvas, seek) {
  let hits = [], layout, previous, slide
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  canvas.addEventListener('click', e => {
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left, y = e.clientY - rect.top
    const bar = hits.find(b => y >= b.top && y < b.bottom && x >= b.left && x <= b.right)
    if (!bar) return
    const nearest = bar.onsets.reduce((a, b) => Math.abs(a.x - x) <= Math.abs(b.x - x) ? a : b)
    previous = slide = null
    seek(nearest.time)
  })
  return ({ track, time, active, index, playing, loop, drawDrumBar }) => {
    const { ctx, w, h } = prepare(canvas)
    const { accent, accentInk, text: foreground, muted, guide, background, staff, preview } = scoreColors
    hits = []
    if (w < 60 || !h) return
    const measures = track.measures
    const first = loop?.first ?? 0, last = loop?.last ?? measures.length - 1
    // The audio clock can land just before the loop start after a restart.
    index = clamp(index, first, last)
    const left = clamp(w * .04, 40, 64), right = w - 12
    const height = h / 2
    const drums = track.kind === 'drums'
    const lines = drums ? 5 : track.tuning.length
    const space = drums ? height / 11.9 : height * .62 / (lines - 1)
    const top = drums ? space * 4.85 : height * .28
    const row = s => top + (s - 1) * space
    const base = clamp(space * .92, 10.5, 22)
    if (layout?.measures !== measures || layout.w !== w || layout.h !== h || layout.first !== first || layout.last !== last) {
      const capacity = w < 681 ? 0 : (right - left) / (2 * (base + 9))
      const rows = tabRows(measures, first, last, capacity)
      layout = { measures, first, last, w, h, rows }
      previous = slide = null
    }
    const current = layout.rows[index]
    const next = layout.rows[current.start + current.count] ?? (loop && layout.rows[first])
    const now = performance.now()
    const wrapped = loop && index === first && previous?.index === last && time < previous.time
    if (!playing || reduced.matches) slide = null
    else if (previous && (current !== previous.current || wrapped || time < previous.time)) {
      // Animate only a continuous crossing, never a jump across the score.
      const elapsed = time - previous.time + (wrapped ? loop.end - loop.start : 0)
      slide = current === previous.next && elapsed >= 0 && elapsed < .25
        ? { row: previous.current, start: now } : null
    }
    previous = playing ? { current, next, index, time } : null
    if (slide && now - slide.start >= 180) slide = null
    const offset = slide ? height * (1 - (now - slide.start) / 180) ** 3 : 0
    if (slide) drawRow(slide.row, offset - height, '已弹')
    drawRow(current, offset, '当前')
    drawRow(next, offset + height, '预备')

    function drawRow(system, y, label) {
      ctx.save()
      ctx.translate(0, y)
      if (y > 0) line(ctx, scoreColors.line, 1, 0, .5, w, .5)
      if (system) drawBars(system, y, label)
      else {
        ctx.fillStyle = muted
        ctx.font = font(clamp(base, 13, 16))
        ctx.fillText(time >= track.duration ? '乐曲结束' : '已到最后一行', w / 2, height / 2)
      }
      ctx.restore()
    }

    function drawBars({ start, count }, y, label) {
      const currentRow = label === '当前'
      const width = (right - left) / count
      const heading = height * .098
      ctx.font = font(clamp(base * .78, 12, 15), 600)
      ctx.fillStyle = currentRow ? accent : guide
      ctx.fillText(label, left / 2, heading, left - 6)
      ctx.font = font(Math.max(10, base * .82))
      for (let i = 1; i <= lines; i++) {
        if (!drums) {
          ctx.fillStyle = muted
          ctx.fillText(pitch(track.tuning[i - 1]), left / 2, row(i), left - 6)
        }
        line(ctx, staff, 1, left, row(i), right, row(i))
      }
      for (const [i, bar] of measures.slice(start, start + count).entries()) {
        const a = left + width * i, b = a + width
        const span = bar.end - bar.start
        const prev = measures[start + i - 1]
        const meter = drums && (!i || bar.numerator !== prev.numerator || bar.denominator !== prev.denominator)
        const pad = drums ? space * ((!i ? 2.7 : 0) + (meter ? 2.9 : 0) + 1.8) : Math.min(width * .08, 46)
        const times = [...new Set([bar.start, ...(bar.drumBeats ?? bar.notes).map(n => n.start)])]
        if (drums) times.sort((a, b) => a - b)
        const unit = Math.min(base * 1.44, (drums ? width - pad : width) * .72 / times.length)
        const room = width - pad - unit * times.length
        // Reserve minimum separation even in a fast grace-note cluster.
        const coords = new Map(times.map((t, j) => [t, a + pad + room * (t - bar.start) / span + j * unit]))
        const x = t => {
          if (coords.has(t)) return coords.get(t)
          const j = times.findLastIndex(time => time <= t)
          if (j < 0) return a + pad
          const from = coords.get(times[j])
          const ratio = (t - times[j]) / ((times[j + 1] ?? bar.end) - times[j])
          return from + ((coords.get(times[j + 1]) ?? b) - from) * ratio
        }
        hits.push({ left: a, right: b, top: y, bottom: y + height, onsets: times.map(t => ({ x: x(t), time: t })) })
        ctx.font = font(Math.max(11, base * .75))
        ctx.fillStyle = muted
        ctx.fillText(bar.number, a + 12, heading, 24)
        const final = !loop && start + i === last
        if (final) line(ctx, staff, 1.2, b - 5, top, b - 5, row(lines))
        line(ctx, staff, final ? 3 : 1.3, b, top, b, row(lines))
        if (drums) {
          if (currentRow && start + i === index) {
            const cx = x(time)
            ctx.globalAlpha = .2
            ctx.fillStyle = accent
            ctx.fillRect(cx - space * .85, space * .55, space * 1.7, height - space)
            ctx.globalAlpha = 1
            line(ctx, accent, 1.3, cx, space * .55, cx, height - space * .45)
          }
          drawDrumBar?.(ctx, { bar, x, left: a, right: b, top, space, clef: !i, meter,
            ink: currentRow ? foreground : preview, accent, background, active: currentRow ? active : [] })
          continue
        }
        ctx.textAlign = 'left'
        ctx.font = font(Math.max(13, base * 1.06), 650)
        ctx.fillStyle = currentRow ? accent : preview
        const symbols = bar.chords?.length ? bar.chords : [{ name: (bar.inferred ? '≈ ' : '') + bar.chord, start: bar.start }]
        symbols.forEach(chord => ctx.fillText(chord.name, Math.max(a + 30, x(chord.start)), heading, width * .45))
        ctx.textAlign = 'center'
        if (currentRow && start + i === index) {
          const cx = x(time)
          ctx.shadowBlur = 16
          ctx.shadowColor = accent
          line(ctx, accent, 2, cx, top * .83, cx, height * .97)
          ctx.beginPath()
          ctx.moveTo(cx - 6, top * .64)
          ctx.lineTo(cx + 6, top * .64)
          ctx.lineTo(cx, top * .83)
          ctx.fillStyle = accent
          ctx.fill()
          ctx.shadowBlur = 0
        }
        for (const note of bar.notes) {
          const cx = x(note.start), cy = row(note.string)
          const on = currentRow && active.includes(note)
          const size = Math.max(8, Math.min(base, unit * .86))
          const text = note.dead ? '×' : String(note.fret)
          ctx.font = font(size, 650)
          const dx = Math.min(unit * .48, ctx.measureText(text).width / 2 + (on ? 7 : 4))
          ctx.fillStyle = on ? accent : background
          ctx.beginPath()
          ctx.roundRect(cx - dx, cy - size * .58, dx * 2, size * 1.16, 3)
          ctx.fill()
          ctx.fillStyle = on ? accentInk : currentRow ? foreground : preview
          ctx.fillText(text, cx, cy, dx * 1.9)
          if (!note.technique || note.dead) continue
          const distance = Math.min(b - cx - 4, (x(Math.min(note.end, bar.end)) - cx) * .78, 85)
          const type = note.technique
          if (distance < 14) continue
          if (type === 'SL') {
            line(ctx, accent, 1.5, cx + dx, cy + 1, cx + distance, cy + (note.slideTo > note.fret ? -6 : 6))
          } else if (type === '~') {
            ctx.fillStyle = accent
            ctx.fillText('∿∿∿', cx + distance / 2 + dx, cy - 5, distance - 6)
          } else {
            let label = type
            if (note.bend) {
              const rise = Math.max(...note.bend.map(p => p.semitones))
              label = rise === 2 ? 'full' : rise === 1 ? '½' : rise / 2 + ''
            }
            const slur = note.bend || ['H', 'P'].includes(type)
            if (slur) arc(ctx, cx + dx, cy - 2, distance - dx, space * .43, note.bend ? accent : foreground, !!note.bend)
            const labelY = cy - space * .69
            ctx.fillStyle = background
            ctx.fillRect(cx + distance / 2 + dx * .4 - size * .74, labelY - size * .34, size * 1.48, size * .68)
            ctx.fillStyle = accent
            ctx.font = font(clamp(base * .65, 10, 15), 600)
            ctx.fillText(label, cx + distance / 2 + dx * .4, labelY, distance - 4)
          }
        }
      }
    }
  }
}
