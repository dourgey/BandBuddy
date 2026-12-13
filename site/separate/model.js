// Perceptual-finetuned SubRoFormer Base (SiLU). Keep in sync with realtime_model.py.
export const SIZE = 207349784
export const DIGEST = 'c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177'
export const MODEL_URL = './models/perceptual-fp16.safetensors'
export const MODELSCOPE_URL = 'https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/srf-v1.0/subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors'
const CACHE = 'bandbuddy-subroformer-base'
// A stable, same-origin key lets imports, previous downloads and mirrors share one copy.
const CACHE_KEY = () => new URL(MODEL_URL + '?sha256=' + DIGEST, location.href).href

export async function isCached() {
  return !!(await (await caches.open(CACHE)).match(CACHE_KEY()))
}

export async function clearModel() {
  await caches.delete(CACHE)
}

export async function verify(buffer) {
  if (buffer.byteLength !== SIZE) throw new Error('文件不匹配，请重新选择。')
  const bytes = await crypto.subtle.digest('SHA-256', buffer)
  const hash = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
  if (hash !== DIGEST) throw new Error('文件校验失败，请重新导入。')
}

async function download(url, progress) {
  progress('加载中', 0)
  const controller = new AbortController()
  let timer
  // Cap time without data, not total transfer time on a slow connection.
  const resetTimeout = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), 20000)
  }
  try {
    resetTimeout()
    const response = await fetch(url, {
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal
    })
    if (!response.ok || !response.body) throw new Error('加载失败。')
    const reader = response.body.getReader()
    const data = new Uint8Array(SIZE)
    let used = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      resetTimeout()
      if (used + value.length > SIZE) throw new Error('文件大小不符。')
      data.set(value, used)
      used += value.length
      progress('加载中', used / SIZE)
    }
    clearTimeout(timer)
    if (used !== SIZE) throw new Error('文件不完整。')
    progress('准备中')
    await verify(data.buffer)
    return data.buffer
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

// Only verified bytes reach either the cache or the tensor parser. Never overwrite
// a working cached model with an incomplete download or an incorrect import.
export async function loadModel(progress, { file, bundled }) {
  const cache = await caches.open(CACHE)
  const key = CACHE_KEY()
  if (!file) {
    const cached = await cache.match(key)
    if (cached) {
      progress('准备中')
      try {
        const buffer = await cached.arrayBuffer()
        await verify(buffer)
        return buffer
      } catch {
        await cache.delete(key)
      }
    }
  }
  let buffer
  if (file) {
    progress('导入中')
    if (file.size !== SIZE) throw new Error('文件不匹配，请重新选择。')
    buffer = await file.arrayBuffer()
    progress('准备中')
    await verify(buffer)
  } else {
    // The offline distribution includes the checkpoint and never contacts a mirror.
    if (!bundled) buffer = await download(MODELSCOPE_URL, progress).catch(() => null)
    if (!buffer) {
      try {
        buffer = await download(MODEL_URL, progress)
      } catch {
        throw new Error('加载失败，请检查网络或导入缓存。')
      }
    }
  }
  try {
    await cache.put(key, new Response(buffer, { headers: { 'Content-Type': 'application/octet-stream' } }))
  } catch {
    throw new Error('存储空间不足，请腾出 200 MiB 后重试。')
  }
  return buffer
}

// Read one tensor at a time. No Python runtime or conversion service required.
export function tensors(buffer) {
  const start = 8 + Number(new DataView(buffer).getBigUint64(0, true))
  const index = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, start - 8)))
  const lookup = new Float32Array(65536)
  for (let i = 0; i < lookup.length; i++) {
    const exp = (i >> 10) & 31
    const mantissa = i & 1023
    lookup[i] = (i & 32768 ? -1 : 1) * (exp ? (1024 + mantissa) * 2 ** (exp - 25) : mantissa * 2 ** -24)
  }
  return name => {
    const { data_offsets: [a, b], dtype } = index[name]
    if (dtype !== 'F16') throw new Error('文件格式不匹配。')
    const raw = new Uint16Array(buffer, start + a, (b - a) / 2)
    const result = new Float32Array(raw.length)
    for (let i = 0; i < raw.length; i++) result[i] = lookup[raw[i]]
    return result
  }
}
