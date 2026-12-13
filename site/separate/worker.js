import { blockAt, HOP, STEMS, Track } from './audio.js'
import { SubbandDSP, WINDOW } from './dsp.js'
import { loadModel, tensors } from './model.js'
import { localDevice, Network } from './network.js'

let previous
function progress(label, fraction) {
  const percent = fraction == null ? null : Math.floor(100 * fraction)
  if (label + percent === previous) return
  previous = label + percent
  self.postMessage({ type: 'progress', label, percent })
}

async function initialise(device, bundled) {
  const weights = tensors(await loadModel(progress, { bundled }))
  progress('准备中')
  const network = new Network(device, weights)
  await network.ready()
  const dsp = new SubbandDSP(weights)
  return { dsp, network }
}

async function separate(device, { channels, bundled }) {
  const { dsp, network } = await initialise(device, bundled)
  const length = channels[0].length
  const count = 1 + Math.ceil(Math.max(0, length - WINDOW) / HOP)
  const tracks = STEMS.map(() => new Track(length))
  progress('分离中', 0)
  // Overlap GPU inference with reconstruction of the preceding window.
  // Only one compute dispatch batch and one reconstruction are in flight.
  let pending
  for (let index = 0; index <= count; index++) {
    let features, prediction
    if (index < count) {
      features = dsp.analyse(blockAt(channels, index * HOP))
      prediction = network.predict(features)
    }
    if (pending) {
      const { input, masks } = pending
      for (let s = 0; s < tracks.length; s++) {
        const stereo = dsp.synthesise(input, masks.subarray(s * input.length, (s + 1) * input.length))
        tracks[s].append(stereo, (index - 1) * HOP, index === count)
        progress('分离中', (index - 1 + (s + 1) / tracks.length) / count)
      }
    }
    if (prediction) pending = { input: features, masks: await prediction }
  }
  return tracks.map(track => track.finish())
}

self.onmessage = async ({ data }) => {
  let device
  try {
    if (data.action === 'cache') {
      await loadModel(progress, data)
      self.postMessage({ type: 'done' })
    } else {
      progress('准备中')
      device = await localDevice()
      const failure = new Promise((_, reject) => {
        device.lost.then(() => reject(new Error('显卡连接中断，请重试。')))
        device.onuncapturederror = event => reject(event.error)
      })
      const tracks = await Promise.race([separate(device, data), failure])
      self.postMessage({ type: 'done', tracks })
    }
  } catch (error) {
    const message = error instanceof RangeError ? '内存不足，请换用较短的音频。'
      : /[\u4e00-\u9fff]/.test(error.message) ? error.message : '处理失败，请查看使用帮助。'
    self.postMessage({ type: 'error', message })
  } finally {
    device?.destroy()
  }
}
