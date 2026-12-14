import { drumKey } from './music.js'

// Group by written beat, independently of playback speed, swing and tempo changes.
// The score is repainted with the moving cursor, so only plan each bar once.
const plans = new WeakMap()
export function planDrumBar(bar) {
  if (plans.has(bar)) return plans.get(bar)
  const beats = bar.drumBeats
  const voices = new Map()
  const compound = bar.denominator === 8 && bar.numerator > 3 && bar.numerator % 3 === 0
  const pulse = (compound ? 12 : 4) / bar.denominator
  for (const beat of beats) {
    if (!voices.has(beat.voice)) voices.set(beat.voice, [])
    const heads = new Map()
    for (const midi of beat.keys) {
      const hit = drumKey(midi)
      heads.set(hit.step, { ...hit, midi })
    }
    voices.get(beat.voice).push({
      ...beat, heads: [...heads.values()].sort((a, b) => a.step - b.step),
      flags: Math.max(0, Math.log2(Math.max(1, beat.duration)) - 2),
      pulse: Math.floor(beat.offset / pulse + .0001)
    })
  }
  const groups = []
  for (const [voice, events] of voices) {
    const down = voices.size > 1 ? voice % 2 === 1 :
      events.every(event => event.heads.every(h => h.target === 'Kick' || h.midi === 44))
    let group
    for (const event of events) {
      const beam = event.flags > 0 && event.heads.length > 0
      if (!beam || !group?.beam || group.pulse !== event.pulse) {
        group = { down, beam, pulse: event.pulse, events: [] }
        groups.push(group)
      }
      group.events.push(event)
    }
  }
  const result = { groups, split: voices.size > 1 }
  plans.set(bar, result)
  return result
}

// All drawing coordinates below are in staff spaces, with the top line at y=0.
let quarterRest

function rest(ctx, x, y, duration, flags) {
  if (duration <= 2) {
    ctx.fillRect(x - .64, Math.round(y) - (duration === 2 ? .5 : 1), 1.28, .5)
  } else if (!flags) {
    quarterRest ??= new Path2D('M-.38 -1.46 L.46 -.46 Q-.26 .06 .44 .72 Q-.55 .39 -.05 1.48 Q-1.08 .55 .02 .42 L-.56 -.26 Q.09 -.76 -.38 -1.46')
    ctx.save()
    ctx.translate(x, y)
    ctx.fill(quarterRest)
    ctx.restore()
  } else {
    const top = y - .64 - (flags - 1) * .45
    ctx.beginPath()
    ctx.moveTo(x + .44, top - .16)
    ctx.lineTo(x - .07 - (flags - 1) * .23, top + 1.58 + (flags - 1) * .78)
    ctx.stroke()
    for (let i = 0; i < flags; i++) {
      const cx = x - i * .23, cy = top + i * .78
      ctx.beginPath()
      ctx.arc(cx - .3, cy, .27, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(cx - .3, cy + .2)
      ctx.quadraticCurveTo(cx + .1, cy + .28, cx + .4, cy)
      ctx.stroke()
    }
  }
}

function head(ctx, hit, x, y, duration, color, background) {
  ctx.save()
  ctx.translate(x, y)
  ctx.strokeStyle = ctx.fillStyle = color
  if (hit.step <= -2) ctx.fillRect(-.95, -.06, 1.9, .12)
  ctx.beginPath()
  if (hit.symbol === '×') {
    ctx.lineWidth = .22
    ctx.moveTo(-.49, -.47)
    ctx.lineTo(.49, .47)
    ctx.moveTo(-.49, .47)
    ctx.lineTo(.49, -.47)
    ctx.stroke()
    if (hit.midi === 46) {
      ctx.beginPath()
      ctx.lineWidth = .15
      ctx.arc(-.08, -1.21, .33, 0, Math.PI * 2)
      ctx.stroke()
    }
  } else if (hit.symbol === '◆') {
    ctx.rotate(Math.PI / 4)
    ctx.fillRect(-.43, -.43, .86, .86)
  } else {
    ctx.ellipse(0, 0, duration === 1 ? .79 : .65, .46, -.34, 0, Math.PI * 2)
    ctx.fill()
    if (duration <= 2) {
      ctx.fillStyle = background
      ctx.beginPath()
      ctx.ellipse(0, 0, .48, .22, duration === 1 ? .95 : -.48, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  ctx.restore()
}

function flag(ctx, x, y, direction) {
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.bezierCurveTo(x + .2, y + direction, x + 1.6, y + direction, x + .78, y + 2.42 * direction)
  ctx.bezierCurveTo(x + 1.05, y + 1.4 * direction, x + .55, y + 1.06 * direction, x, y + .78 * direction)
  ctx.fill()
}

export function drawDrumBar(ctx, { bar, x, left, right, top, space, clef, meter, ink, accent, background, active }) {
  ctx.save()
  ctx.translate(left, top)
  ctx.scale(space, space)
  ctx.fillStyle = ctx.strokeStyle = ink
  ctx.lineWidth = .15
  if (clef) {
    ctx.fillRect(1, 1, .44, 2)
    ctx.fillRect(1.82, 1, .44, 2)
  }
  if (meter) {
    ctx.font = 'bold 2.6px Georgia, serif'
    ctx.fillText(bar.numerator, clef ? 4.36 : 1.66, 1.09, 2.6)
    ctx.fillText(bar.denominator, clef ? 4.36 : 1.66, 3.09, 2.6)
  }
  const at = event => (x(event.start) - left) / space
  const { groups, split } = planDrumBar(bar)
  if (!groups.length || (groups.length === 1 && !groups[0].events[0].heads.length)) {
    rest(ctx, (at(bar) + (right - left) / space) / 2, 2, 1, 0)
    ctx.restore()
    return
  }
  for (const { events, down } of groups) {
    const dir = down ? -1 : 1
    const stem = event => at(event) + dir * .53
    const edge = down ? Math.max(...events.map(e => e.heads.at(-1)?.step ?? 0)) / 2
      : Math.min(...events.map(e => e.heads[0]?.step ?? 0)) / 2
    const end = down ? Math.min(6.4, edge + 2.8) : Math.max(-3.55, edge - 3)
    for (const [index, event] of events.entries()) {
      const { heads, flags, duration, dots } = event
      const cx = at(event), sx = stem(event)
      const restY = split ? (down ? 3.4 : .6) : 2
      if (!heads.length) rest(ctx, cx, restY, duration, flags)
      if (heads.length && duration > 1) {
        const base = (down ? heads[0] : heads.at(-1)).step / 2
        ctx.fillRect(sx - .075, base, .15, end - base)
        for (let level = 0; level < flags; level++) {
          const y = end + dir * level * .69
          if (events.length === 1) {
            flag(ctx, sx, y, dir)
            continue
          }
          const prev = events[index - 1], next = events[index + 1]
          // A lone sixteenth within a beamed group gets a short secondary beam.
          if (next?.flags > level) ctx.fillRect(sx - .07, y, stem(next) - sx + .14, dir * .42)
          else if (!(prev?.flags > level)) {
            const other = prev ?? next
            const dx = stem(other) - sx
            ctx.fillRect(sx, y, Math.sign(dx) * Math.min(1.35, Math.abs(dx) * .4), dir * .42)
          }
        }
      }
      let previous
      for (const hit of heads) {
        const on = active.some(n => n.start === event.start && n.midi === hit.midi)
        const adjacent = previous === hit.step - 1
        head(ctx, hit, cx + (adjacent ? dir * 1.08 : 0), hit.step / 2, duration, on ? accent : ink, background)
        previous = adjacent ? undefined : hit.step
      }
      for (let d = 0; d < dots; d++) {
        for (const hit of heads.length ? heads : [{ step: restY * 2 }]) {
          ctx.beginPath()
          ctx.arc(cx + 1.04 + d * .48, Math.ceil(hit.step / 2) - .5, .15, 0, Math.PI * 2)
          ctx.fill()
        }
      }
    }
    if (events[0].tuplet > 1 && events.length > 1) {
      ctx.font = 'italic bold 1.25px Georgia, serif'
      ctx.fillText(events[0].tuplet, (stem(events[0]) + stem(events.at(-1))) / 2, end - dir * .64)
    }
  }
  ctx.restore()
}
