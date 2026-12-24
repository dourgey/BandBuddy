import path from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { NetworkSettings } from '../packages/shared/src/domain.js'
import { prepareRealtimeWeights, realtimeWeights } from '../src/main/realtime-weights.js'
import { artifactValid } from '../src/main/artifact-download.js'

vi.mock('../src/main/artifact-download.js', () => ({ artifactValid: vi.fn() }))
const network = { proxyMode: 'system' } as NetworkSettings
const download = vi.fn()
const status = vi.fn()
const prepare = (signal = new AbortController().signal) =>
  prepareRealtimeWeights('sprime-v2', 'models', { download }, network, signal, status)

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(artifactValid).mockResolvedValue(false)
})

it.each(['base', 'sprime-v2'] as const)('opens verified %s weights offline', async model => {
  vi.mocked(artifactValid).mockResolvedValue(true)
  await prepareRealtimeWeights(model, 'models', { download }, network, new AbortController().signal, status)
  expect(artifactValid).toHaveBeenCalledWith(path.join('models', 'subroformer', realtimeWeights[model].filename), realtimeWeights[model])
  expect(download).not.toHaveBeenCalled()
})

it.each(['base', 'sprime-v2'] as const)('uses the public ModelScope release first for %s', async model => {
  const checkpoint = realtimeWeights[model]
  download.mockImplementationOnce(async (_, __, ___, ____, progress) => {
    progress({ received: checkpoint.size / 4, source: 'modelscope.cn', attempt: 1 })
  })
  await prepareRealtimeWeights(model, 'models', { download }, network, new AbortController().signal, status)
  expect(download).toHaveBeenCalledOnce()
  expect(download).toHaveBeenCalledWith(checkpoint, path.join('models', 'subroformer', checkpoint.filename),
    network, expect.any(AbortSignal), expect.any(Function))
  const name = model === 'base' ? 'subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors' : 'sprime_v2_f16.gguf'
  expect(checkpoint.urls[0]).toBe(`https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/srf-v1.1/${name}`)
  expect(checkpoint.urls[1]).toMatch(model === 'base' ? /^https:\/\/huggingface\.co\// : /^https:\/\/www\.modelscope\.cn\/.*\/resolve\/[0-9a-f]{40}\/sprime_v2_f16\.gguf$/)
  expect(checkpoint.sha256).toMatch(/^[a-f0-9]{64}$/)
  expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/ModelScope.*25%/))
})

it('cancels during local verification without opening a network connection', async () => {
  const controller = new AbortController()
  vi.mocked(artifactValid).mockImplementationOnce(async () => { controller.abort(); return false })
  await expect(prepare(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(download).not.toHaveBeenCalled()
})

it('uses the original S′ v2 LFS artifact as the final fallback and reports its actual source', async () => {
  const checkpoint = realtimeWeights['sprime-v2']
  expect(checkpoint.urls.at(-1)).toBe('https://github.com/open-string/Separatit/raw/4c7eb67d75196f39414077865f549011c85a135c/models/sprime_v2_f16.gguf')
  expect(checkpoint.sha256).toBe('ab8ad67d615a227551bb202962c43492ee6d13bfdc5bd74a96668c53a79e4638')
  download.mockImplementationOnce(async (_, __, ___, ____, progress) => {
    progress({ received: checkpoint.size / 2, source: 'github.com', attempt: 1 })
  })
  await prepare()
  expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/GitHub.*50%/))
})

it.each([
  ['net::ERR_CONNECTION_RESET', /S′ v2 权重下载失败.*ERR_CONNECTION_RESET.*导入本地 GGUF/],
  ['ARTIFACT_HASH_MISMATCH', /权重校验失败/],
  ['ENOSPC', /磁盘空间不足/],
  ['EPERM', /目录权限/]
] as const)('explains %s while preserving the underlying cause', async (failure, message) => {
  const cause = new Error(failure)
  download.mockRejectedValueOnce(cause)
  await expect(prepare()).rejects.toMatchObject({ cause, message: expect.stringMatching(message) })
})
