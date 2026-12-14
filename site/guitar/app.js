import * as icons from './vendor/icons.js'
import { demo } from './demo.js'
import { Player } from './player.js'
import { activeAt, analysis, bendAt, clamp, focusAt, fretAt, indexTrack, markersFor,
  modelFrets, names, octaveName, pitch, standard, upperBound } from './music.js'
import { createGrid, createTab, drawCurve, drumPads } from './views.js'

const $ = id => document.getElementById(id)
function icon(element, name) {
  element.dataset.icon = name
  element.replaceChildren(icons.createElement(icons[name], { 'aria-hidden': 'true' }))
}
document.querySelectorAll('[data-icon]').forEach(el => icon(el, el.dataset.icon))
const player = new Player()
const drawGrid = createGrid($('grid'))
const drawTab = createTab($('tab'), time => player.seek(time))
const params = new URLSearchParams(location.search)
let mode = params.get('mode') === 'grid' ? 'grid' : '3d'
let range = ['whole', 'neck'].includes(params.get('range')) ? params.get('range') : 'focus'
if (['tele', 'prs', 'jem'].includes(params.get('model'))) $('model').value = params.get('model')
const isKit = () => track.kind === 'drums'
const currentModel = () => track.kind || $('model').value
const modelFiles = {
  lp: './models/lp.glb', tele: './models/tele.glb', prs: './models/prs.glb',
  jem: './models/jem.glb', bass: './models/bass.glb', drums: './models/tama.glb',
}
let preferredMode = mode, stringRange = range, drumRange = range === 'whole' ? 'whole' : 'focus'
let loadedModel, loadingModel, selecting = 0
if (params.get('label') === 'play') $('label').value = 'play'
let overlay = 'pentatonic', key = ''
let track, index = 0, focus, guitar, modelRequest, drawDrumBar
let messageTimer, pending = false, mixing = false, redraw = true, lastTime, lastPlaying, animateUntil = 0

function notify(message, duration = 4700) {
  clearTimeout(messageTimer)
  $('message').textContent = message
  $('message').hidden = !message
  if (duration) messageTimer = setTimeout(() => $('message').hidden = true, duration)
}

function formatTime(seconds) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(n => String(n).padStart(2, '0')).join(':')
}

function setText(id, value) {
  if ($(id).textContent !== value) $(id).textContent = value
}

function updateSlider(input) {
  const min = Number(input.min)
  input.style.setProperty('--pct', (input.valueAsNumber - min) / (Number(input.max) - min) * 100 + '%')
}

function showRange(value) {
  range = isKit() ? (value === 'whole' ? 'whole' : 'focus') : mode === 'grid' && value === 'whole' ? 'neck' : value
  for (const button of document.querySelectorAll('[data-range]')) {
    button.setAttribute('aria-pressed', button.dataset.range === range)
    const target = button.dataset.range
    button.hidden = isKit() ? mode === 'grid' || target === 'neck' : mode === 'grid' && target === 'whole'
    if (target === 'whole') button.textContent = isKit() ? '全鼓组' : '整琴'
    if (target === 'focus') button.textContent = isKit() ? '鼓手视角' : '演奏区'
  }
  $('stage').classList.toggle('whole', range === 'whole')
  redraw = true
}

function canRender() {
  if (isKit()) return true
  if (track.kind === 'bass') return track.tuning.length === 4 && track.lastFret <= modelFrets.bass
  return track.tuning.length === 6 && track.lastFret <= modelFrets[currentModel()]
}

// Decode embedded GLB images directly. The website's content security
// policy allows same-origin requests but blocks fetching temporary blob URLs.
function embeddedTextures(parser) {
  return {
    name: 'BandBuddyEmbeddedTextures',
    loadTexture(index) {
      const { source } = parser.json.textures[index]
      const image = parser.json.images[source]
      if (image?.bufferView == null || typeof createImageBitmap !== 'function') return null
      return parser.loadTextureImage(index, source, {
        isImageBitmapLoader: true,
        load(_url, resolve, _progress, reject) {
          parser.getDependency('bufferView', image.bufferView)
            .then(bytes => createImageBitmap(new Blob([bytes], { type: image.mimeType }), { colorSpaceConversion: 'none' }))
            .then(resolve, reject)
        },
      })
    },
  }
}

async function fetchModel(model, signal) {
  const response = await fetch(new URL(modelFiles[model], import.meta.url), { signal, priority: 'low' })
  if (!response.ok) throw new Error('模型下载失败，HTTP ' + response.status)
  return response.arrayBuffer()
}

async function showMode(value) {
  if (value === '3d' && !canRender()) {
    notify('弦数或品位超出当前模型范围，已使用简洁指板。')
    value = 'grid'
  }
  mode = value
  const model = currentModel()
  document.body.dataset.kind = track.kind || 'guitar'
  for (const button of document.querySelectorAll('[data-mode]')) {
    button.setAttribute('aria-pressed', mode === button.dataset.mode)
  }
  $('model-select').hidden = mode === 'grid' || !!track.kind
  $('instrument-name').hidden = mode === 'grid' || !track.kind
  setText('instrument-name', isKit() ? 'TAMA Starclassic' : 'Fender Precision Bass')
  showRange(isKit() ? drumRange : stringRange)
  if (mode === '3d' && loadingModel === model) return
  modelRequest?.abort()
  modelRequest = null
  loadingModel = null
  if (mode === '3d' && loadedModel === model) {
    $('loading').hidden = true
    return
  }
  $('loading').hidden = mode === 'grid'
  if (mode === 'grid') {
    guitar?.dispose()
    guitar = null
    loadedModel = null
    $('stage').querySelector('.view')?.remove()
    $('grid').hidden = false
    return
  }
  loadingModel = model
  if (loadedModel && (['bass', 'drums'].includes(loadedModel) || track.kind)) {
    guitar?.dispose()
    guitar = null
    loadedModel = null
    $('stage').querySelector('.view')?.remove()
    $('grid').hidden = false
  }
  const host = document.createElement('div')
  host.className = 'view'
  const request = modelRequest = new AbortController()
  try {
    // Fetch only the selected GLB alongside its renderer and the shared Three.js
    // dependency. No WebGL context is held during a slow download.
    const [renderer, data, { GLTFLoader }] = await Promise.all([
      isKit() ? import('./drums3d.js') : import('./guitar3d.js'),
      fetchModel(model, request.signal),
      import('./vendor/three.js'),
    ])
    if (request.signal.aborted) return
    const load = () => new GLTFLoader().register(embeddedTextures).parseAsync(data, '')
    const loaded = await renderer.createInstrument(host, { model, load, invalidate: () => { redraw = true } })
    if (request.signal.aborted) {
      loaded.dispose()
      return
    }
    guitar?.dispose()
    $('stage').querySelector('.view')?.remove()
    $('stage').append(host)
    guitar = loaded
    loadedModel = model
    loadingModel = null
    $('grid').hidden = true
    $('loading').hidden = true
    redraw = true
  } catch (error) {
    if (request.signal.aborted) return
    console.warn('模型加载失败', error)
    showMode('grid')
    notify('未能载入模型，已切换为简洁视图。请检查网络或 WebGL 2 支持。')
  } finally {
    if (modelRequest === request) modelRequest = null
  }
}

function selectTrack(selected) {
  player.select(selected)
  track = player.track
  const drums = isKit()
  if (drums && !drawDrumBar) {
    import('./drum-score.js').then(module => {
      drawDrumBar = module.drawDrumBar
      redraw = true
    }).catch(() => notify('鼓谱加载失败，请刷新页面重试。'))
  }
  const title = drums ? '鼓组五线谱' : ({ 4:'四线谱', 5:'五线谱', 6:'六线谱', 7:'七线谱', 8:'八线谱' }[track.tuning.length] || '指法谱')
  setText('tab-name',title)
  $('tab').setAttribute('aria-label',title + '，上行演奏，下行预览。点击定位')
  document.querySelector('.tab').setAttribute('aria-label',title)
  document.querySelector('.instrument').setAttribute('aria-label',drums ? '动态鼓组' : '动态指板')
  document.querySelector('.theory').hidden = drums
  $('label').parentElement.hidden = drums
  $('distortion').parentElement.hidden = !player.selected.guitar
  $('grid').setAttribute('aria-label', drums ? '简洁鼓垫' : '简洁指板')
  document.querySelector('[data-mode=grid]').lastChild.textContent = drums ? '简洁鼓垫' : '简洁指板'
  document.querySelector('[data-mode="3d"]').lastChild.textContent = drums ? '立体鼓组' : '吉他英雄'
  setText('loading',drums ? '正在加载 TAMA 鼓组…' : '正在加载「吉他英雄」…')
  document.querySelector('.legend span').textContent = drums ? '当前击打' : '当前音'
  if (!track.kind && track.lastFret > 22 && track.lastFret <= 24 && !canRender()) $('model').value = 'prs'
  for (const option of $('model').options) {
    option.disabled = !track.kind && track.lastFret > modelFrets[option.value]
  }
  $('track').value = selected
  $('distortion').value = Math.round(player.distortion * 100)
  showDistortion()
  const tuning = drums ? '标准鼓组' : track.standardIntervals && track.tuning[0] === standard[0]
    ? '标准调弦' : [...track.tuning].reverse().map(pitch).join(' ')
  setText('tuning', tuning + (track.capo ? ' · Capo ' + track.capo : ''))
  $('tuning').title = drums ? 'General MIDI' : [...track.tuning].reverse().map(octaveName).join('  ')
  $('seek').max = track.duration
  setText('duration', formatTime(track.duration))
  focus = null
  redraw = true
  showMode(preferredMode)
  if (track.inferredFingering) notify('这条贝斯轨没有弦品标记，已按音高估算指法。')
}

const solo = document.querySelector('[data-mix=solo]')
const all = document.querySelector('[data-mix=all]')
function showMix() {
  solo.setAttribute('aria-pressed', !player.ensemble)
  all.setAttribute('aria-pressed', player.ensemble)
  all.textContent = mixing ? '加载音色' : '全部音轨'
  all.setAttribute('aria-busy', mixing)
  all.disabled = player.parts.length < 2 || mixing || pending
  all.title = player.parts.length < 2 ? '此谱只有一条可播放的音轨' : '播放全部 ' + player.parts.length + ' 条音轨'
}

async function changeMix(ensemble) {
  if (player.ensemble === ensemble) return
  const parts = player.parts
  if (ensemble) {
    mixing = true
    showMix()
    try {
      await player.prepareBacking()
    } catch {
      if (player.parts === parts) notify('伴奏音色加载失败，请检查网络后重试。请重新选择音轨。')
      return
    } finally {
      if (player.parts === parts) {
        mixing = false
        showMix()
      }
    }
  }
  if (player.parts !== parts) return
  player.setEnsemble(ensemble)
  showMix()
}
solo.onclick = () => changeMix(false)
all.onclick = () => changeMix(true)

function loadSong(song, fallbackTitle = '') {
  const title = song.title?.trim() || fallbackTitle
  selecting++
  player.load(song.tracks.map(indexTrack), song.backing)
  mixing = false
  key = ''
  $('title').textContent = title
  $('title').title = title
  $('track').replaceChildren(...player.visible.map((p, i) => {
    const name = p.track.name
    const prefix = p.visual?.kind === 'drums' ? '鼓组' : p.visual ? '贝斯' : ''
    return new Option(!prefix || name.includes(prefix) ? name : prefix + ' · ' + name, i)
  }))
  $('demo').hidden = song !== demo
  $('credit').hidden = song === demo
  const initial = song === demo ? player.visible.findIndex(p => p.visual?.kind === params.get('model')) : -1
  selectTrack(Math.max(0,initial))
  showMix()
}

// Parse a replacement separately. A failed import leaves the current parts,
// playhead, loop and each guitar's tone available.
async function readSong(file) {
  if (pending) return
  if (!file.size || file.size > 32 * 1024 * 1024 || !/\.(gp[345x]?|gtp)$/i.test(file.name)) {
    notify('请选择 32 MB 以内的 Guitar Pro 乐谱（GP3、GP4、GP5、GPX、GP 或 GTP）。')
    return
  }
  player.pause()
  selecting++
  pending = true
  showMix()
  $('track').disabled = $('upload').disabled = $('restore').disabled = true
  notify('正在读取乐谱…', 0)
  let worker, timeout
  try {
    worker = new Worker(new URL('./reader.js', import.meta.url), { type: 'module' })
    const bytes = new Uint8Array(await file.arrayBuffer())
    const data = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('读取超时，请尝试缩短曲谱或减少反复次数。')), 30000)
      worker.onmessage = event => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data)
      worker.onerror = () => reject(new Error('读谱组件加载失败，请刷新页面再试。'))
      worker.postMessage({ bytes }, [bytes.buffer])
    })
    notify(/\.gtp$/i.test(file.name) ? '旧版 GTP 兼容为实验功能，请核对弦品和节奏。' : '')
    loadSong(data, file.name.replace(/\.[^.]+$/, ''))
  } catch (error) {
    notify(error.message)
  } finally {
    clearTimeout(timeout)
    worker?.terminate()
    pending = false
    showMix()
    $('track').disabled = $('upload').disabled = $('restore').disabled = false
  }
}

$('track').onchange = async event => {
  const next = Number(event.target.value)
  const token = ++selecting
  if (!player.visible[next].guitar && !player.playSample && player.playing) {
    try { await player.prepareBacking() }
    catch {
      if (token !== selecting) return
      $('track').value = player.visible.indexOf(player.selected)
      notify('伴奏音色加载失败，请检查网络后重试。')
      return
    }
  }
  if (token === selecting) selectTrack(next)
}
$('upload').onclick = () => $('file').click()
$('file').onchange = event => {
  const file = event.target.files[0]
  if (file) readSong(file)
  event.target.value = ''
}
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return
  event.preventDefault()
  $('drop').hidden = false
})
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) $('drop').hidden = true
})
document.addEventListener('drop', event => {
  event.preventDefault()
  $('drop').hidden = true
  if (event.dataTransfer.files[0]) readSong(event.dataTransfer.files[0])
})

function togglePlay() {
  if (player.playing) player.pause()
  else player.play().catch(() => notify('无法启动音频，请检查浏览器音频权限。'))
}
function step(delta) {
  player.pause()
  const i = delta < 0 ? upperBound(track.notes, player.time - .0001) - 1 : upperBound(track.notes, player.time + .0001)
  player.seek(track.notes[i]?.start ?? (delta < 0 ? 0 : track.duration))
}
function jump(i) {
  player.seek(track.bars[clamp(i, 0, track.bars.length - 1)].start)
}
$('play').onclick = togglePlay
$('back').onclick = () => step(-1)
$('forward').onclick = () => step(1)
$('rewind').onclick = () => player.seek(0)
$('prev').onclick = () => jump(index - 1)
$('next').onclick = () => jump(index + 1)
$('seek').oninput = e => player.seek(e.target.valueAsNumber)
function updateSpeed() {
  const slider = $('speed')
  player.setSpeed(slider.valueAsNumber)
  const text = player.speed.toFixed(2) + '×'
  setText('speed-value', text)
  slider.setAttribute('aria-valuetext', text)
  updateSlider(slider)
}
$('speed').oninput = updateSpeed
$('speed').onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  const direction = ['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : -1
  const slider = event.currentTarget
  slider.value = (Math.round(slider.valueAsNumber * 100) + direction) / 100
  updateSpeed()
}
$('speed-reset').onclick = () => {
  $('speed').value = 1
  updateSpeed()
}
function showDistortion() {
  const slider = $('distortion')
  const percent = slider.value + '%'
  setText('distortion-value', percent)
  slider.setAttribute('aria-valuetext', slider.valueAsNumber ? percent : '0% 清音')
  updateSlider(slider)
}
$('distortion').oninput = event => {
  player.setDistortion(event.target.valueAsNumber / 100)
  showDistortion()
}

function volume(value) {
  player.setVolume(value / 100)
  $('volume').value = value
  updateSlider($('volume'))
  icon($('mute'), value ? 'Volume2' : 'VolumeX')
  $('mute').title = value ? '静音' : '取消静音'
  $('mute').setAttribute('aria-label', $('mute').title)
}
let lastVolume = 80
$('volume').oninput = event => volume(event.target.valueAsNumber)
$('mute').onclick = () => {
  if (player.volume) {
    lastVolume = player.volume * 100
    volume(0)
  } else volume(lastVolume)
}
document.addEventListener('keydown', e => {
  if ($('dialog').open || e.altKey || e.ctrlKey || e.metaKey || e.target.matches('select,input')) return
  if (e.code === 'Space' && !e.target.matches('button')) {
    e.preventDefault()
    if (!e.repeat) togglePlay()
  }
  if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
    e.preventDefault()
    step(e.key === 'ArrowLeft' ? -1 : 1)
  }
})
document.addEventListener('bandbuddy-theme-change', () => { redraw = true })

document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
  preferredMode = b.dataset.mode
  if (mode !== preferredMode) showMode(preferredMode)
})
document.querySelectorAll('[data-range]').forEach(b => b.onclick = () => {
  if (isKit()) drumRange = b.dataset.range
  else stringRange = b.dataset.range
  showRange(b.dataset.range)
})
$('label').onchange = () => redraw = true
$('model').onchange = () => { focus = null; showMode('3d') }
$('fullscreen').hidden = !document.fullscreenEnabled
$('fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await document.documentElement.requestFullscreen()
  } catch { notify('此浏览器当前无法全屏。') }
}
document.onfullscreenchange = () => icon($('fullscreen'), document.fullscreenElement ? 'Minimize' : 'Maximize')

const dialog = $('dialog')
function showDialog(section, title) {
  setText('dialog-title', title)
  for (const el of dialog.querySelectorAll('form,#instructions')) el.hidden = el.id !== section
  dialog.showModal()
}
$('help').onclick = () => showDialog('instructions', '使用帮助')
$('close').onclick = () => dialog.close()
$('restore').onclick = () => { dialog.close(); loadSong(demo) }
$('key').add(new Option('跟随谱面调号', ''))
for (const tonic of names) {
  $('key').add(new Option(tonic + ' 大调', tonic))
  $('key').add(new Option(tonic + ' 小调', tonic + 'm'))
}
$('scale').onclick = () => {
  $('key').value = key
  $('overlay').value = overlay
  const bar = track.measures[index]
  setText('basis', '当前调号 ' + (bar.key || 'C') + '。调号可能是制谱软件的默认值，可在这里调整。' +
    '缺少可识别的和弦时，和弦音视图回退到五声音阶。CAGED 根据当前主音和把位估算。')
  $('overlay').querySelector('[value=shape]').disabled = !track.standardIntervals
  showDialog('settings', '指板分析')
}
$('settings').onsubmit = e => {
  e.preventDefault()
  key = $('key').value
  overlay = $('overlay').value
  redraw = true
  dialog.close()
}
$('position').onclick = () => {
  $('jump').max = track.bars.length
  $('jump').value = index + 1
  showDialog('jump-form', '跳转到小节')
}
$('jump-form').onsubmit = e => {
  e.preventDefault()
  jump($('jump').valueAsNumber - 1)
  dialog.close()
}
$('loop').onclick = () => {
  $('from').max = $('to').max = track.bars.length
  $('from').value = (player.loop?.first ?? index) + 1
  $('to').value = (player.loop?.last ?? Math.min(index + 1, track.bars.length - 1)) + 1
  $('unloop').disabled = !player.loop
  setText('loop-info', '按实际播放顺序选择，共 ' + track.bars.length + ' 小节。跳出所选范围将取消循环。')
  showDialog('range-form', '小节循环')
}
$('range-form').onsubmit = e => {
  e.preventDefault()
  const first = $('from').valueAsNumber - 1, last = $('to').valueAsNumber - 1
  if (first > last) return setText('loop-info', '结束小节不能早于起始小节。')
  player.loop = { first, last, start: track.bars[first].start, end: track.bars[last].end }
  jump(first)
  dialog.close()
  if (!player.playing) togglePlay()
  redraw = true
}
$('unloop').onclick = () => {
  player.loop = null
  redraw = true
  dialog.close()
}

const techniques = { B: '推弦', SL: '滑音', H: '击弦', P: '勾弦', x: '闷音', PM: '掌根制音', NH: '自然泛音', AH: '人工泛音', T: '点弦', '~': '揉弦' }
function drawTheory(frame, bar, scale) {
  const { active, time, track, range, labelMode } = frame
  const note = active.find(n => n.bend) || active.find(n => n.technique) || active[0]
  setText('chord', bar.chord ? (bar.inferred ? '≈ ' : '') + bar.chord : '—')
  $('chord').title = bar.inferred ? '由同时发声的音推测' : bar.chord ? '谱面和弦' : '此小节没有和弦标记'
  setText('scale-name', scale.name)
  $('scale').title = scale.fallback ? '未识别到和弦，回退到五声音阶' : '设置调性与指板叠加'
  const degrees = $('degrees')
  const signature = scale.intervals.join(',')
  if (degrees.dataset.steps !== signature) {
    degrees.dataset.steps = signature
    degrees.replaceChildren(...scale.intervals.map(v => {
      const dot = document.createElement('span')
      dot.textContent = scale.degree(scale.root + v)
      return dot
    }))
  }
  const played = active.filter(n => !n.dead).map(n => scale.degree(n.midi + frame.bend(n) + frame.fret(n) - n.fret))
  for (const dot of degrees.children) dot.classList.toggle('on', played.includes(dot.textContent))
  $('shape').hidden = !scale.shape
  if (scale.shape) $('shape').lastElementChild.textContent = scale.shape.shape + ' 形'
  $('gesture').hidden = !note?.technique
  setText('technique', techniques[note?.technique] || '')
  $('curve').hidden = !(note?.bend || note?.vibrato || note?.slideTo != null)
  if (!$('curve').hidden) drawCurve($('curve'), note, time)
  const onlyActive = range === 'whole' || labelMode === 'play'
  $('root-legend').hidden = $('scale-legend').hidden = onlyActive
  setText('scale-legend', scale.useChord ? '和弦音' : '音阶音')
  const detail = active.map(n => {
    if (n.dead) return n.string + ' 弦 ×'
    const peak = n.bend && Math.max(...n.bend.map(p => p.semitones))
    const target = peak || (n.slideTo != null ? n.slideTo - n.fret : 0)
    const name = octaveName(n.midi) + (target ? ' → ' + octaveName(n.midi + target) : '')
    if (active.length > 1) return name
    return n.string + ' 弦 ' + n.fret + ' 品   ' + name + (n.finger != null ? '   指法 ' + n.finger : '')
  })
  setText('detail', detail.join('  ') || '休止')
  drawPosition(bar,time)
}
function drawPosition(bar,time) {
  const tempo = bar.tempos?.findLast(change => change.start <= time)
  setText('tempo', Math.round(tempo?.bpm ?? bar.bpm) + ' BPM')
  setText('meter', bar.numerator + '/' + bar.denominator)
  setText('position', '第 ' + (index + 1) + ' / ' + track.bars.length + ' 小节')
}

function render() {
  const { time, playing, loop } = player
  index = Math.max(0, upperBound(track.measures, time) - 1)
  const measure = track.measures[index]
  const chord = measure.chords?.findLast(c => c.start <= time)
  const bar = measure.chords?.length ? { ...measure, chord: chord?.name || '' } : measure
  const active = activeAt(track, time)
  const drums = isKit()
  focus = drums ? [0, 0] : focusAt(track, active, time, $('stage').clientWidth, focus)
  const scale = drums ? null : analysis(track, bar, key, overlay, (focus[0] + focus[1]) / 2 - 1)
  const labelMode = $('label').value
  const label = (midi, fret) => labelMode === 'pitch' ? pitch(midi) :
    ['fret', 'play'].includes(labelMode) ? String(Math.round(fret)) : scale.degree(midi)
  const lastFret = !drums && canRender() ? modelFrets[currentModel()] : track.lastFret
  const markers = drums ? [] : markersFor(track, focus, range, active, time, scale, labelMode, label, lastFret)
  const frame = { track, time, index, playing, loop, range, active, markers, labelMode, focus, label, lastFret,
    bend: n => bendAt(n, time), fret: n => fretAt(n, time) }
  if (guitar) {
    try { guitar.draw(frame) }
    catch { showMode('grid'); notify('3D 渲染中断，已切换为简洁视图。') }
  }
  if (!guitar) drums ? drumPads($('grid'), frame) : drawGrid(frame)
  if (redraw || time !== lastTime || playing !== lastPlaying) {
    drawTab({ ...frame, drawDrumBar })
    if (drums) {
      $('root-legend').hidden = $('scale-legend').hidden = true
      setText('detail', [...new Set(active.map(n => n.name))].join(' · ') || '休止')
      drawPosition(bar,time)
    } else drawTheory(frame, bar, scale)
    $('prev').disabled = !index
    $('next').disabled = index === track.bars.length - 1
    $('loop').setAttribute('aria-pressed', !!loop)
    $('loop').title = loop ? '循环第 ' + (loop.first + 1) + ' 至 ' + (loop.last + 1) + ' 小节' : '循环设置'
    $('seek').value = time
    updateSlider($('seek'))
    setText('elapsed', formatTime(time))
    if (playing !== lastPlaying) {
      icon($('play'), playing ? 'Pause' : 'Play')
      $('play').setAttribute('aria-label', playing ? '暂停' : '播放')
    }
    animateUntil = performance.now() + 770
    lastPlaying = playing
    lastTime = time
    redraw = false
  }
}

function tick(now) {
  player.tick()
  if (redraw || player.playing || player.time !== lastTime || player.playing !== lastPlaying || now < animateUntil) render()
  requestAnimationFrame(tick)
}

loadSong(demo)
volume(80)
updateSpeed()
const resize = new ResizeObserver(() => redraw = true)
resize.observe($('stage'))
resize.observe($('tab'))
window.addEventListener('resize', () => redraw = true)
requestAnimationFrame(tick)
