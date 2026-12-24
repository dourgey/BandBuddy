import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetworkSettings } from '@shared/domain.js'
import { artifactValid } from '../src/main/artifact-download.js'
import { checkNativeSix, nativeSixAvailable, prepareNativeSixGraph, runNativeSix } from '../src/main/native-six.js'
import type { AppPaths } from '../src/main/paths.js'
import { runProcess } from '../src/main/process.js'
import type { RuntimeNetwork } from '../src/main/runtime-network.js'

vi.mock('../src/main/artifact-download.js', () => ({ artifactValid: vi.fn() }))
vi.mock('../src/main/process.js', () => ({ runProcess: vi.fn() }))

describe('on-demand ONNX six-stem engine', () => {
  let root: string
  const paths = { separationDirectory: () => root } as AppPaths
  const network = { proxyMode: 'system' } as NetworkSettings
  const download = vi.fn<RuntimeNetwork['download']>()
  const status = vi.fn()
  const model = 'htdemucs_6s.onnx'
  const prepare = (signal = new AbortController().signal) =>
    prepareNativeSixGraph(paths, path.join(root, '模型目录'), { download }, network, signal, status)
  beforeEach(async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(process, 'arch', 'get').mockReturnValue('x64')
    root = await mkdtemp(path.join(os.tmpdir(), 'bb-six-'))
    await writeFile(path.join(root, 'bandbuddy-separate.exe'), '')
    await writeFile(path.join(root, 'onnxruntime.dll'), '')
    vi.mocked(artifactValid).mockResolvedValue(false)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.resetAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('exposes a model-free build without reading or downloading weights during startup checks', async () => {
    expect(nativeSixAvailable(paths)).toBe(true)
    vi.mocked(runProcess).mockResolvedValue({ code: 0, stdout: '{"runner":1,"onnxruntime":"1.28.0","device":"cpu"}', stderr: '' })
    await checkNativeSix(paths, new AbortController().signal)
    expect(runProcess).toHaveBeenCalledWith(path.join(root, 'bandbuddy-separate.exe'), ['--version'], expect.any(Object))
    expect(artifactValid).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('does not offer or fetch a model on unsupported or incomplete installations', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    expect(nativeSixAvailable(paths)).toBe(false)
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(process, 'arch', 'get').mockReturnValue('arm64')
    expect(nativeSixAvailable(paths)).toBe(false)
    vi.spyOn(process, 'arch', 'get').mockReturnValue('x64')
    await rm(path.join(root, 'onnxruntime.dll'))
    expect(nativeSixAvailable(paths)).toBe(false)
    await expect(prepare()).rejects.toMatchObject({ code: 'NATIVE_SIX_MISSING' })
    expect(download).not.toHaveBeenCalled()
  })

  it.each(['bundled', 'cached'])('uses the verified %s graph for inference without networking', async location => {
    const file = location === 'bundled' ? path.join(root, model) : path.join(root, '模型目录', 'onnx', model)
    vi.mocked(artifactValid).mockImplementation(async candidate => candidate === file)
    const resolved = await prepare()
    expect(resolved).toBe(file)
    expect(download).not.toHaveBeenCalled()
    expect(status).not.toHaveBeenCalled()
    vi.mocked(runProcess).mockImplementation(async (_exe, _args, options) => {
      options?.onStdoutLine?.('{"frames":128,"peaks":{}}')
      return { code: 0, stdout: '', stderr: '' }
    })
    await runNativeSix(paths, resolved, 'in.wav', 'out', new AbortController().signal, vi.fn())
    expect(runProcess).toHaveBeenCalledWith(path.join(root, 'bandbuddy-separate.exe'),
      ['--model', file, '--input', 'in.wav', '--output', 'out'], expect.any(Object))
  })

  it('passes a pinned graph, proxy policy and progress to the shared resumable downloader, then reuses the cache', async () => {
    const file = path.join(root, '模型目录', 'onnx', model)
    const controller = new AbortController()
    download.mockImplementation(async (artifact, destination, _settings, _signal, progress) => {
      const item = { id: artifact.id, source: 'modelscope.cn', attempt: 1, total: artifact.size! }
      progress?.({ ...item, received: item.total / 2 })
      progress?.({ ...item, received: item.total })
      vi.mocked(artifactValid).mockImplementation(async candidate => candidate === destination)
      return destination
    })
    expect(await prepare(controller.signal)).toBe(file)
    expect(await prepare()).toBe(file)
    expect(download).toHaveBeenCalledOnce()
    expect(download).toHaveBeenCalledWith({
      id: 'htdemucs-6s-onnx', filename: model, size: 114628114,
      sha256: '23b8998567e2db1757c2ffe2956aaefbbdb9209e13112c2831c740aaeecf24fc',
      urls: [
        'https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/5d9e7ff5e6e78aa7afc47b5c1aa088ac4414b3ea/htdemucs_6s.onnx',
        'https://www.modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/5d9e7ff5e6e78aa7afc47b5c1aa088ac4414b3ea/htdemucs_6s.onnx'
      ]
    }, file, network, controller.signal, expect.any(Function))
    expect(status).toHaveBeenCalledWith(expect.stringMatching(/ModelScope.*50%/), .5)
    expect(status).toHaveBeenLastCalledWith(expect.stringContaining('校验'), 1)
  })

  it('cancels before a network request or while a download finishes', async () => {
    const local = new AbortController()
    vi.mocked(artifactValid).mockImplementationOnce(async () => { local.abort(); return false })
    await expect(prepare(local.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(download).not.toHaveBeenCalled()
    const remote = new AbortController()
    download.mockImplementationOnce(async () => { remote.abort(); return 'unused' })
    await expect(prepare(remote.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(runProcess).not.toHaveBeenCalled()
  })

  it.each([['ARTIFACT_HASH_MISMATCH', 'MODEL_HASH_MISMATCH'], ['DOWNLOAD_HTTP_403', 'MODEL_DOWNLOAD_FAILED']])(
    'fails a job on %s without passing an untrusted graph to the engine', async (reason, code) => {
      const cause = new Error(reason)
      download.mockRejectedValueOnce(cause)
      await expect(prepare()).rejects.toMatchObject({ code, cause })
      expect(runProcess).not.toHaveBeenCalled()
    })
})
