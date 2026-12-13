import { RATE } from './dsp.js'
import { clearModel, isCached } from './model.js'
import { Player, clock, drawIdle } from './player.js'

const $ = id => document.getElementById(id)
const report = message => { $('error').textContent = message }
const player = new Player($('players'), report)
let audio, song, worker
let state = 'empty'
const supported = window.isSecureContext && 'caches' in window
const bundled = document.documentElement.hasAttribute('data-bundled')
const storageMessage = '无法使用缓存，请检查站点权限。'

function show(next) {
  state = next
  const busy = next === 'reading' || next === 'running'
  $('drop').hidden = next !== 'empty'
  $('workspace').hidden = next === 'empty'
  $('demo').hidden = next !== 'empty'
  $('players').hidden = busy
  $('reset').hidden = busy
  $('ready').hidden = next !== 'ready'
  $('running').hidden = !busy
  $('cancel').hidden = next === 'reading'
  $('cache-options').hidden = busy
}

async function refreshCache() {
  try {
    const cached = supported && await isCached()
    if (worker) return
    $('cache-detail').textContent = cached ? '已缓存' : '尚未缓存'
    $('clear-model').hidden = !cached
    $('download-model').hidden = cached
  } catch {
    $('cache-error').textContent = storageMessage
  }
}

function reset() {
  player.clear()
  audio = null
  song = null
  $('name').textContent = ''
  $('meta').textContent = ''
  show('empty')
  report('')
}

async function select(file) {
  if (worker || state !== 'empty') return
  report('')
  show('reading')
  song = file?.name || '示例音频'
  $('name').textContent = song
  progress('读取中')
  try {
    let bytes
    if (file) bytes = await file.arrayBuffer()
    else {
      const response = await fetch('./demo.mp3')
      if (!response.ok) throw new Error('demo')
      bytes = await response.arrayBuffer()
    }
    const decoder = new OfflineAudioContext(2, 1, RATE)
    audio = await decoder.decodeAudioData(bytes)
    if (!audio.length) throw new Error('empty')
    if (audio.numberOfChannels > 2) {
      const mix = new OfflineAudioContext(2, audio.length, RATE)
      const source = mix.createBufferSource()
      source.buffer = audio
      source.connect(mix.destination)
      source.start()
      audio = await mix.startRendering()
    }
    $('meta').textContent = clock(audio.duration)
    show('ready')
    player.set(audio)
    $('start').focus({ preventScroll: true })
  } catch {
    reset()
    report(file ? '无法读取，请换一个音频文件。' : '示例加载失败，请重试。')
  }
}

function progress(label, percent = null, caching = false) {
  const bar = $(caching ? 'cache-progress' : 'progress')
  const value = percent === null ? '' : percent + '%'
  if (percent === null) bar.removeAttribute('value')
  else bar.value = percent
  if (caching) $('cache-detail').textContent = [label, value].join(' ')
  else {
    $('stage').textContent = label
    $('percentage').textContent = value
  }
}

function endJob() {
  worker?.terminate()
  worker = null
  if (state === 'running') show('ready')
  $('cache-progress').hidden = true
  $('cancel-model').hidden = true
  $('import-model').hidden = false
  if ($('help-dialog').open) refreshCache()
}

function run(action, file) {
  if (worker) return
  const caching = action === 'cache'
  const fail = message => {
    endJob()
    if (caching) $('cache-error').textContent = message
    else report(message)
  }
  if (!supported) return fail(storageMessage)
  report('')
  $('cache-error').textContent = ''
  if (caching) {
    $('cancel-model').hidden = false
    $('cache-progress').hidden = false
    for (const id of ['download-model', 'import-model', 'clear-model']) $(id).hidden = true
  } else {
    player.stop(0)
    show('running')
  }
  progress('准备中', null, caching)
  try {
    const task = new Worker('./worker.js', { type: 'module', name: '音轨分离' })
    worker = task
    task.onmessage = ({ data }) => {
      if (task !== worker) return
      if (data.type === 'progress') return progress(data.label, data.percent, caching)
      if (data.type === 'error') return fail(data.message)
      endJob()
      if (data.tracks) {
        show('done')
        player.set(audio, data.tracks, song.replace(/\.[^.]+$/, ''))
        $('reset').focus({ preventScroll: true })
      }
    }
    task.onerror = () => {
      if (worker === task) fail('处理失败，请刷新重试。')
    }
    if (caching) task.postMessage({ action, file, bundled })
    else {
      const left = audio.getChannelData(0).slice()
      const right = audio.numberOfChannels > 1 ? audio.getChannelData(1).slice() : left
      task.postMessage({ action, bundled, channels: [left, right] }, left === right ? [left.buffer] : [left.buffer, right.buffer])
    }
  } catch {
    fail('无法开始，请换用较短的音频。')
  }
}

$('drop').onclick = () => $('audio-file').click()
$('audio-file').onchange = event => {
  const file = event.target.files[0]
  event.target.value = ''
  if (file) select(file)
}
window.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return
  event.preventDefault()
  if (state === 'empty' && !document.querySelector('dialog[open]')) $('drop').classList.add('drag')
})
window.addEventListener('dragleave', event => {
  if (!event.relatedTarget) $('drop').classList.remove('drag')
})
window.addEventListener('drop', event => {
  event.preventDefault()
  $('drop').classList.remove('drag')
  if (document.querySelector('dialog[open]')) return
  const file = event.dataTransfer.files[0]
  if (file) select(file)
})
$('demo').onclick = () => select()
$('reset').onclick = reset
$('start').onclick = () => run('separate')
$('cancel').onclick = endJob
$('instructions').onclick = () => {
  $('cache-error').textContent = supported ? '' : storageMessage
  $('help-dialog').showModal()
  if (!worker) refreshCache()
}
$('download-model').onclick = () => run('cache')
$('import-model').onclick = () => $('model-file').click()
$('model-file').onchange = event => {
  const file = event.target.files[0]
  event.target.value = ''
  if (file) run('cache', file)
}
$('clear-model').onclick = async () => {
  try {
    await clearModel()
    $('cache-error').textContent = ''
    await refreshCache()
  } catch {
    $('cache-error').textContent = '无法清除缓存，请检查站点权限。'
  }
}
$('cancel-model').onclick = endJob
$('help-dialog').onclose = () => {
  if (worker && state !== 'running') endJob()
  $('cache-options').open = false
}
$('help-dialog').querySelector('.close').onclick = () => $('help-dialog').close()
new ResizeObserver(() => drawIdle($('wave'))).observe($('wave'))
window.addEventListener('pagehide', () => {
  player.stop()
  if (worker) endJob()
})
if (!supported) report(storageMessage)
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(bundled ? './offline.js?bundled' : './offline.js').catch(() => {
    report('离线缓存不可用，请保持联网。')
  })
}
