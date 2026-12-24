import { existsSync } from 'node:fs'
import path from 'node:path'
import { LEGACY_STEM_ORDER } from '@shared/domain.js'
import { artifactValid } from './artifact-download.js'
import { DiagnosticError } from './diagnostic-errors.js'
import type { AppPaths } from './paths.js'
import { processFailure, runProcess } from './process.js'
import type { RuntimeManager } from './runtime.js'

const binary = 'bandbuddy-separate.exe'
const model = 'htdemucs_6s.onnx'
const graph = {
  size: 114628114,
  sha256: '23b8998567e2db1757c2ffe2956aaefbbdb9209e13112c2831c740aaeecf24fc'
}

export function nativeSixAvailable(paths: AppPaths): boolean {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !paths.separationDirectory) return false
  const root = paths.separationDirectory()
  return [binary, model, 'onnxruntime.dll'].every(file => existsSync(path.join(root, file)))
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

export async function runNativeSix(paths: AppPaths, source: string, output: string,
  signal: AbortSignal, progress: (fraction: number) => void): Promise<Awaited<ReturnType<RuntimeManager['runWorker']>>> {
  signal.throwIfAborted()
  if (!nativeSixAvailable(paths)) throw new DiagnosticError('NATIVE_SIX_MISSING', '本机缺少兼容六轨组件，请使用完整的 Windows x64 软件包')
  const root = paths.separationDirectory()
  const file = path.join(root, model)
  if (!await artifactValid(file, graph)) throw new DiagnosticError('NATIVE_SIX_INVALID', '内置六轨模型校验失败，请重新解压软件包')
  signal.throwIfAborted()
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
