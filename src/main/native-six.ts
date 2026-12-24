import { existsSync } from 'node:fs'
import path from 'node:path'
import { LEGACY_STEM_ORDER, type NetworkSettings } from '@shared/domain.js'
import { artifactValid, type Artifact } from './artifact-download.js'
import { DiagnosticError, evidenceText } from './diagnostic-errors.js'
import type { AppPaths } from './paths.js'
import { processFailure, runProcess } from './process.js'
import type { RuntimeManager } from './runtime.js'
import type { RuntimeNetwork } from './runtime-network.js'

const binary = 'bandbuddy-separate.exe'
const model = 'htdemucs_6s.onnx'
const revision = '5d9e7ff5e6e78aa7afc47b5c1aa088ac4414b3ea'
const graph = {
  id: 'htdemucs-6s-onnx',
  filename: model,
  size: 114628114,
  sha256: '23b8998567e2db1757c2ffe2956aaefbbdb9209e13112c2831c740aaeecf24fc',
  urls: ['modelscope.cn', 'www.modelscope.cn'].map(host =>
    `https://${host}/models/Zzzzzzorz/BandBuddy-Models/resolve/${revision}/${model}`)
} satisfies Artifact

// Startup and the environment check only probe the native engine. The graph
// is optional until a queued job actually needs the CPU runner.
export function nativeSixAvailable(paths: AppPaths): boolean {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !paths.separationDirectory) return false
  const root = paths.separationDirectory()
  return [binary, 'onnxruntime.dll'].every(file => existsSync(path.join(root, file)))
}

export async function prepareNativeSixGraph(paths: AppPaths, modelRoot: string, client: Pick<RuntimeNetwork, 'download'>,
  network: NetworkSettings, signal: AbortSignal, status: (message: string, fraction: number) => void): Promise<string> {
  signal.throwIfAborted()
  if (!nativeSixAvailable(paths)) throw new DiagnosticError('NATIVE_SIX_MISSING', '本机缺少兼容六轨组件，请使用完整的 Windows x64 软件包')
  const bundled = path.join(paths.separationDirectory(), model)
  const cached = path.join(modelRoot, 'onnx', model)
  for (const file of [bundled, cached]) {
    const valid = await artifactValid(file, graph)
    signal.throwIfAborted()
    if (valid) return file
  }

  status('正在连接 ModelScope，准备下载兼容六轨模型', 0)
  try {
    // RuntimeNetwork coalesces requests, resumes .part files and checks the
    // exact byte count and SHA-256 before atomically promoting the download.
    await client.download(graph, cached, network, signal, ({ received, source }) => {
      if (signal.aborted || source === 'cache') return
      const fraction = received / graph.size
      status(fraction === 1 ? '正在校验兼容六轨模型'
        : `正在从 ModelScope 下载兼容六轨模型 · ${Math.floor(fraction * 100)}%`, fraction)
    })
    signal.throwIfAborted()
    return cached
  } catch (error) {
    signal.throwIfAborted()
    const reason = evidenceText(error)
    if (/ENOSPC|EACCES|EPERM|EROFS|ENOTDIR|EBUSY/.test(reason)) throw error
    const invalid = /HASH_MISMATCH|DOWNLOAD_TOO_LARGE|UNEXPECTED_HTML/.test(reason)
    throw new DiagnosticError(invalid ? 'MODEL_HASH_MISMATCH' : 'MODEL_DOWNLOAD_FAILED',
      invalid ? '兼容六轨模型校验失败，请重试' : '兼容六轨模型下载失败，请检查网络或代理后重试',
      { component: graph.id, stage: '兼容六轨模型下载' }, error)
  }
}

export async function checkNativeSix(paths: AppPaths, signal: AbortSignal): Promise<void> {
  const root = paths.separationDirectory()
  const result = await runProcess(path.join(root, binary), ['--version'], { signal, cwd: root, timeoutMs: 10000 })
  if (result.code !== 0) throw processFailure(result, 'NATIVE_SIX_FAILED', { stage: '内置六轨自检' })
  const version = JSON.parse(result.stdout)
  if (version.runner !== 1 || version.onnxruntime !== '1.28.0' || version.device !== 'cpu') {
    throw new DiagnosticError('NATIVE_SIX_INVALID', '内置六轨组件版本不匹配，请重新解压软件包')
  }
}

export async function runNativeSix(paths: AppPaths, file: string, source: string, output: string,
  signal: AbortSignal, progress: (fraction: number) => void): Promise<Awaited<ReturnType<RuntimeManager['runWorker']>>> {
  signal.throwIfAborted()
  const root = paths.separationDirectory()
  let metadata: { frames: number; peaks: Record<string, number> } | undefined
  const stall = new AbortController()
  const timer = setTimeout(() => stall.abort(), 30 * 60 * 1000)
  timer.unref()
  try {
    const result = await runProcess(path.join(root, binary), ['--model', file, '--input', source, '--output', output], {
      cwd: root, signal: AbortSignal.any([signal, stall.signal]), stage: 'ONNX 基础六轨',
      onStdoutLine: line => {
        let row
        try { row = JSON.parse(line) } catch { return }
        if (typeof row?.progress === 'number' && row.progress >= 0 && row.progress <= 1) {
          timer.refresh()
          progress(row.progress)
        }
        if (Number.isSafeInteger(row?.frames) && row.frames > 0 && row.peaks) metadata = row
      }
    })
    signal.throwIfAborted()
    if (stall.signal.aborted) throw new DiagnosticError('NATIVE_SIX_STALLED', '兼容六轨长时间没有进度，请重试')
    if (result.code !== 0) throw processFailure(result, 'NATIVE_SIX_FAILED', { stage: 'ONNX 基础六轨' })
  } finally {
    clearTimeout(timer)
  }
  if (!metadata) throw new Error('INVALID_STEM_FORMAT')
  const { frames, peaks } = metadata
  // Never take paths from subprocess output. The shared encoder validates all six peaks and files.
  const files = Object.fromEntries(LEGACY_STEM_ORDER.map(type => [type, path.join(output, type + '.wav')]))
  const stats = Object.fromEntries(LEGACY_STEM_ORDER.map(type => [type, { peak: peaks[type] }]))
  return { code: 0, error: null, result: { files, stats, frames, sampleRate: 44100, channels: 2, modelRevision: 'htdemucs-6s-onnx-23b89985' } }
}
