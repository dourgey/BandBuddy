const $ = id => document.getElementById(id)
const low = 30, high = 300
const limit = n => Math.min(high, Math.max(low, Math.round(n)))
const key = 'bandbuddy-metronome-v1'
let saved
try { saved = JSON.parse(localStorage.getItem(key)) } catch { /* Settings are optional. */ }
let bpm = Number.isFinite(saved?.bpm) ? limit(saved.bpm) : 120
for (const id of ['meter', 'sound']) {
  if (Array.from($(id).options).some(o => o.value === saved?.[id])) $(id).value = saved[id]
}
if (Number.isFinite(saved?.volume)) $('volume').value = saved.volume

const count = () => parseInt($('meter').value, 10)
function pattern() {
  const compound = ['6/8', '9/8', '12/8'].includes($('meter').value)
  return Array.from({ length: count() }, (_, i) => i === 0 || (compound && i % 3 === 0))
}
let accents = Array.isArray(saved?.accents) && saved.accents.length === count()
  ? saved.accents.map(Boolean) : pattern()
let context, pulse, gain, loading, running = false, run = 0
let taps = [], tapTimer, litTimer
const settings = () => ({ bpm, accents, sound: $('sound').value, meter: $('meter').value, volume: +$('volume').value })

function sync() {
  const config = settings()
  if (pulse) pulse.port.postMessage({ ...config, running, run })
  try { localStorage.setItem(key, JSON.stringify(config)) } catch { /* Private browsing. */ }
}

function setVolume() {
  const level = +$('volume').value
  $('volume').style.setProperty('--level', level + '%')
  $('volume').setAttribute('aria-valuetext', level + '%')
  if (gain) gain.gain.setTargetAtTime((level / 100) ** 1.4, context.currentTime, .006)
}

function renderBeats() {
  $('beats').replaceChildren(...accents.map((accent, index) => {
    const btn = document.createElement('button')
    btn.setAttribute('aria-label', '第 ' + (index + 1) + ' 拍重音')
    btn.setAttribute('aria-pressed', accent)
    btn.onclick = () => {
      accents[index] = !accents[index]
      btn.setAttribute('aria-pressed', accents[index])
      sync()
    }
    return btn
  }))
}

function light({ data }) {
  if (!running || data.run !== run || document.hidden) return
  const item = $('beats').children[data.beat]
  if (!item) return
  // Account for device latency without using UI timers for sound generation.
  const output = context.getOutputTimestamp?.()
  const delay = output?.performanceTime
    ? output.performanceTime - performance.now() + (data.at - output.contextTime) * 1000
    : (data.at - context.currentTime + (context.outputLatency || 0)) * 1000
  if (delay < -120) return
  setTimeout(() => {
    if (!running || data.run !== run || !item.isConnected) return
    clearTimeout(litTimer)
    document.querySelector('.lit')?.classList.remove('lit')
    item.classList.add('lit')
    litTimer = setTimeout(() => item.classList.remove('lit'), Math.min(170, 27000 / bpm))
  }, Math.max(0, Math.min(450, delay)))
}

async function connect() {
  await context.audioWorklet.addModule('./pulse.js')
  pulse = new AudioWorkletNode(context, 'bandbuddy-pulse', {
    numberOfInputs: 0, outputChannelCount: [1], processorOptions: { ...settings(), running, run }
  })
  gain = context.createGain()
  gain.gain.value = (+$('volume').value / 100) ** 1.4
  pulse.connect(gain).connect(context.destination)
  pulse.port.onmessage = light
  pulse.onprocessorerror = () => {
    stop()
    pulse.disconnect()
    pulse = null
    loading = null
    $('error').textContent = '声音中断，请重新开始。'
  }
}

function renderToggle() {
  $('toggle').setAttribute('aria-pressed', running)
  $('toggle').querySelector('span').textContent = running ? '停止' : '开始'
}

function stop() {
  run++
  running = false
  renderToggle()
  sync()
  document.querySelector('.lit')?.classList.remove('lit')
  if (context?.state === 'running') context.suspend().catch(() => {})
}

async function toggle() {
  if (running) return stop()
  const token = ++run
  running = true
  renderToggle()
  $('error').textContent = ''
  try {
    context ??= new AudioContext({ latencyHint: 'interactive' })
    const resumed = context.resume()
    loading ??= connect()
    await Promise.all([resumed, loading])
    if (run !== token) return
    setVolume()
    sync()
  } catch {
    if (run !== token) return
    loading = null
    stop()
    $('error').textContent = '无法播放，请使用支持音频的浏览器并允许发声。'
  }
}

// The wider low-speed portion of the dial allows fine tempo adjustments.
const dial = $('dial')
const angle = t => (t * 204 - 102) * Math.PI / 180
const point = (t, r) => [220 + r * Math.sin(angle(t)), 220 - r * Math.cos(angle(t))]
const marks = Array.from({ length: 73 }, (_, i) => {
  const mark = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  const major = i % 6 === 0
  mark.setAttribute('d', 'M' + point(i / 72, 198) + 'L' + point(i / 72, major ? 177 : 187))
  mark.setAttribute('stroke-width', major ? '2' : '1')
  $('ticks').append(mark)
  return mark
})
function setTempo(value) {
  bpm = limit(value)
  const t = Math.sqrt((bpm - low) / (high - low))
  const [x, y] = point(t, 208)
  $('arc').setAttribute('d', 'M' + point(0, 208) + 'A208 208 0 ' + (204*t > 180 ? 1 : 0) + ' 1 ' + x + ' ' + y)
  $('handle').setAttribute('cx', x)
  $('handle').setAttribute('cy', y)
  marks.forEach((mark, i) => mark.classList.toggle('reached', i / 72 <= t))
  $('speed').value = bpm
  dial.setAttribute('aria-valuenow', bpm)
  dial.setAttribute('aria-valuetext', bpm + ' BPM')
  sync()
}
function drag(event) {
  const rect = dial.getBoundingClientRect()
  const x = event.clientX - rect.left - rect.width / 2
  const y = rect.top + rect.width / 2 - event.clientY
  if (Math.hypot(x, y) < rect.width * .29) return
  const t = Math.max(0, Math.min(1, (Math.atan2(x, y) * 180 / Math.PI + 102) / 204))
  setTempo(low + t * t * (high - low))
}
dial.onpointerdown = e => {
  if (e.button !== 0) return
  dial.setPointerCapture(e.pointerId)
  drag(e)
}
dial.onpointermove = e => { if (dial.hasPointerCapture(e.pointerId)) drag(e) }
dial.onkeydown = e => {
  const target = { ArrowLeft: bpm-1, ArrowRight: bpm+1, ArrowDown: bpm-1, ArrowUp: bpm+1,
    Home: low, End: high, PageUp: bpm+10, PageDown: bpm-10 }[e.key]
  if (target != null) { e.preventDefault(); setTempo(target) }
}
$('speed').onfocus = () => $('speed').select()
$('speed').onblur = () => setTempo(/^\d+$/.test($('speed').value) ? +$('speed').value : bpm)
$('speed').onkeydown = e => {
  if (e.key === 'Escape') $('speed').value = bpm
  if (['Enter', 'Escape'].includes(e.key)) $('speed').blur()
  if (['ArrowUp', 'ArrowDown'].includes(e.key)) dial.onkeydown(e)
}
for (const [id, step] of [['slower', -1], ['faster', 1]]) {
  const btn = $(id)
  let repeat
  function update() {
    setTempo(bpm + step)
    repeat = setTimeout(update, 75)
  }
  btn.onpointerdown = e => {
    if (e.button || !e.isPrimary) return
    btn.setPointerCapture(e.pointerId)
    setTempo(bpm + step)
    repeat = setTimeout(update, 420)
  }
  btn.onlostpointercapture = () => clearTimeout(repeat)
  btn.onclick = e => { if (e.detail === 0) setTempo(bpm + step) }
}
function tap() {
  const now = performance.now()
  if (now - taps.at(-1) > 2200) taps = []
  if (now - taps.at(-1) < 120) return
  taps.push(now)
  if (taps.length > 8) taps.shift()
  if (taps.length >= 2) setTempo(60000 * (taps.length - 1) / (now - taps[0]))
  clearTimeout(tapTimer)
  $('tap').classList.add('flash')
  tapTimer = setTimeout(() => $('tap').classList.remove('flash'), 115)
}
$('tap').onclick = tap
$('toggle').onclick = toggle
$('meter').onchange = () => { accents = pattern(); renderBeats(); sync() }
$('sound').onchange = sync
$('volume').oninput = () => { setVolume(); sync() }
$('instructions').onclick = () => $('guide').showModal()
$('guide').querySelector('.close').onclick = () => $('guide').close()
window.addEventListener('keydown', e => {
  if (e.repeat || e.altKey || e.ctrlKey || e.metaKey || $('guide').open || e.target.matches('input,select')) return
  if (e.code === 'Space' && !e.target.matches('button:not(#toggle)')) {
    e.preventDefault()
    toggle()
  } else if (e.code === 'KeyT') tap()
})
window.addEventListener('pagehide', stop)
renderBeats()
setVolume()
setTempo(bpm)
