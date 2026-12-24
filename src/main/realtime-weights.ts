import path from 'node:path'
import type { NetworkSettings } from '@shared/domain.js'
import { artifactValid, type DownloadProgress } from './artifact-download.js'
import type { RuntimeNetwork } from './runtime-network.js'
import { sprimeBytes, sprimeFilename, sprimeSha256 } from './sprime-model.js'

const repository = 'Zzzzzzorz/BandBuddy-Models'
const mirror = `https://modelscope.cn/models/${repository}/resolve/srf-v1.1`
const revision = '9ee9b22fa59275787f4dcacf6f6a26a2e7708fb0'
const baseFile = 'subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors'

export const realtimeWeights = {
  base: {
    id: 'subroformer-perceptual', filename: 'perceptual-fp16.safetensors', size: 207349784,
    sha256: 'c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177',
    urls: [
      `${mirror}/${baseFile}`,
      `https://huggingface.co/archimickey/SubRoformer/resolve/391ad82f0db325724fcefd40850d51ae27a9c115/checkpoints/${baseFile}`
    ]
  },
  'sprime-v2': {
    id: 'subroformer-sprime-v2', filename: sprimeFilename, size: sprimeBytes, sha256: sprimeSha256,
    urls: [
      `${mirror}/${sprimeFilename}`,
      `https://www.modelscope.cn/models/${repository}/resolve/${revision}/${sprimeFilename}`,
      `https://github.com/open-string/Separatit/raw/4c7eb67d75196f39414077865f549011c85a135c/models/${sprimeFilename}`
    ]
  }
}

export async function prepareRealtimeWeights(model: keyof typeof realtimeWeights, root: string,
  client: Pick<RuntimeNetwork, 'download'>, settings: NetworkSettings, signal: AbortSignal,
  status: (message: string) => void): Promise<void> {
  const weights = realtimeWeights[model]
  const file = path.join(root, 'subroformer', weights.filename)
  const label = model === 'base' ? 'Base' : 'S′ v2'
  const verifying = `正在校验 ${label} 权重`
  let last = 0, previous = ''
  const progress = ({ source, received, attempt }: DownloadProgress): void => {
    if (signal.aborted || source === 'cache') return
    const key = source + attempt
    if (previous === key && Date.now() - last < 250) return
    last = Date.now()
    previous = key
    const site = source === 'huggingface.co' ? 'Hugging Face' : source === 'github.com' ? 'GitHub' : 'ModelScope'
    status(received === weights.size ? verifying
      : `正在从 ${site} 下载 ${label} 权重 · ${Math.floor(received * 100 / weights.size)}%`)
  }

  signal.throwIfAborted()
  status(verifying)
  if (await artifactValid(file, weights)) return
  signal.throwIfAborted()
  status(`正在连接下载源，准备下载 ${label} 权重`)
  try {
    await client.download(weights, file, settings, signal, progress)
  } catch (error) {
    signal.throwIfAborted()
    const reason = String(error)
    if (/ENOSPC/.test(reason)) throw new Error('模型目录磁盘空间不足，请清理空间后重试', { cause: error })
    if (/EACCES|EPERM|EROFS/.test(reason)) throw new Error('无法写入模型目录，请检查目录权限后重试', { cause: error })
    const code = reason.match(/ERR_[A-Z_]+|DOWNLOAD_HTTP_\d+|DOWNLOAD_\w+_TIMEOUT/)?.[0]
    const message = /HASH_MISMATCH|DOWNLOAD_TOO_LARGE/.test(reason)
      ? `${label} 权重校验失败，请重试。`
      : `${label} 权重下载失败${code ? `（${code}）` : ''}，请检查网络或代理后重试。`
    throw new Error(message + (model === 'sprime-v2' ? '也可导入本地 GGUF 文件。' : ''), { cause: error })
  }
}
