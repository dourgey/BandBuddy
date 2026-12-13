// Stage exactly one verified checkpoint for the static site's same-origin GET.
// Browser users need neither Node nor a desktop installation.
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MODEL_URL, MODELSCOPE_URL, verify } from '../site/separate/model.js'

const directory = fileURLToPath(new URL('../site/separate/', import.meta.url))
const target = resolve(directory, MODEL_URL)
const desktop = process.env.LOCALAPPDATA && join(
  process.env.LOCALAPPDATA, 'BandBuddy', 'envs', 'models', 'subroformer', 'perceptual-fp16.safetensors'
)
const upstream = 'https://huggingface.co/archimickey/SubRoformer/resolve/391ad82f0db325724fcefd40850d51ae27a9c115/checkpoints/subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors'

async function download() {
  for (const url of [MODELSCOPE_URL, upstream]) {
    console.log('Downloading SubRoFormer Base FP16 (198 MiB) from', new URL(url).hostname)
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error('Model download failed: HTTP ' + response.status)
      const bytes = new Uint8Array(await response.arrayBuffer())
      await verify(bytes)
      return bytes
    } catch (error) {
      if (url === upstream) throw error
      console.warn('ModelScope download failed, trying upstream.')
    }
  }
}

const source = process.argv[2] ?? [target, desktop].find(path => path && existsSync(path))
const bytes = source ? await readFile(source) : await download()
if (source) await verify(bytes)
if (!source || resolve(source) !== target) {
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, bytes)
}
console.log('Verified SHA-256:', target)
