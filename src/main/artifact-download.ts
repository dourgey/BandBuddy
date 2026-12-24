import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DiagnosticError, errorEvidence, evidenceText, redactDiagnostics } from './diagnostic-errors.js'
import { diagnostics } from './diagnostics.js'

export interface Artifact {
  id: string
  filename: string
  urls: string[]
  sha256: string
  size?: number
  expandedSize?: number
}
export interface DownloadProgress { id: string; received: number; total: number | null; source: string; attempt: number }
export interface DownloadAttempt { id: string; source: string; attempt: number; at: string; result: string; evidence?: import('@shared/environment.js').ErrorEvidence; elapsedMs?: number }

export function downloadRetryable(error: unknown): boolean {
  return !/HTTP_(?:400|401|403|404|407|410)|CERT|SSL|TLS|SIGNATURE|MANIFEST|CATALOG|UNEXPECTED_HTML/i.test(evidenceText(error))
}
export function downloadRetryDelay(error: unknown, base = 500): number {
  const value = error instanceof DiagnosticError ? Number(error.details.retryAfterMs) : 0
  return Math.min(30_000, Math.max(base, Number.isFinite(value) ? value : 0))
}
type Fetcher = (url: string, options: RequestInit) => Promise<Response>

// All runtime clients share this limit, including repair and model downloads.
let running = 0
const queue: Array<() => void> = []
async function slot(signal: AbortSignal): Promise<() => void> {
  if (running >= 2) await new Promise<void>((resolve, reject) => {
    const wake = (): void => { signal.removeEventListener('abort', cancel); resolve() }
    const cancel = (): void => { const i = queue.indexOf(wake); if (i >= 0) queue.splice(i, 1); reject(signal.reason ?? new Error('INSTALL_CANCELLED')) }
    queue.push(wake); signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
  // A released slot is reserved for the waiter before new callers can enter.
  else running++
  return () => { const next = queue.shift(); if (next) next(); else running-- }
}
export async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}
export async function artifactValid(file: string, artifact: Pick<Artifact, 'size' | 'sha256'>): Promise<boolean> {
  try { return (artifact.size === undefined || (await stat(file)).size === artifact.size) && await fileDigest(file) === artifact.sha256 } catch { return false }
}
async function recoverRestart(partial: string, artifact: Artifact): Promise<void> {
  const restart = partial + '.restart'
  const size = await stat(restart).then(info => info.size).catch(() => 0)
  if (!size) return
  const previous = await stat(partial).then(info => info.size).catch(() => 0)
  // A server ignoring Range downloads into a separate file. Keep the longest
  // incomplete prefix, or a fully verified replacement, across interruptions.
  if ((size > previous && (artifact.size === undefined || size < artifact.size)) || await artifactValid(restart, artifact)) await rename(restart, partial)
  else await rm(restart, { force: true })
}

/** Streaming, resumable, hash-bound downloads. An HTTP success is never readiness. */
export class ArtifactDownloader {
  // Each runtime service owns its network policy, but they may request the
  // same checkpoint. Only one writer may touch a destination and its .part.
  private static readonly pending = new Map<string, { work: Promise<string>; signal: AbortSignal; identity: string }>()
  private readonly attempts: DownloadAttempt[] = []
  diagnostics(): DownloadAttempt[] { return structuredClone(this.attempts) }
  private record(artifact: Artifact, url: string, attempt: number, result: string, error?: unknown, elapsedMs?: number): void {
    const item: DownloadAttempt = JSON.parse(redactDiagnostics({ id: artifact.id, source: new URL(url).hostname, attempt, at: new Date().toISOString(), result: result.slice(0, 300), ...(error ? { evidence: errorEvidence(error) } : {}), elapsedMs }))
    this.attempts.push(item)
    diagnostics.record({ component: 'network', stage: `download:${artifact.id}`, result, details: item })
    if (this.attempts.length > 300) this.attempts.shift()
  }
  constructor(private readonly fetcher: Fetcher, private readonly timing = { connect: 10_000, idle: 60_000 }) {}
  async download(artifact: Artifact, destination: string, signal: AbortSignal, progress?: (value: DownloadProgress) => void): Promise<string> {
    signal.throwIfAborted()
    const key = path.resolve(destination)
    const identity = JSON.stringify([artifact.sha256, artifact.size ?? null])
    const previous = ArtifactDownloader.pending.get(key)
    if (previous) {
      if (previous.identity !== identity) throw new Error('ARTIFACT_DESTINATION_CONFLICT')
      let abort!: () => void
      const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })
      try {
        await Promise.race([previous.work, stopped])
        signal.throwIfAborted()
        return destination
      } catch (error) {
        signal.throwIfAborted()
        if (!previous.signal.aborted) throw error
        // The owner was cancelled. Resume its verified prefix for this caller.
        return this.download(artifact, destination, signal, progress)
      } finally { signal.removeEventListener('abort', abort) }
    }
    const work = this.perform(artifact, destination, signal, progress).finally(() => ArtifactDownloader.pending.delete(key))
    ArtifactDownloader.pending.set(key, { work, signal, identity })
    return work
  }
  private async perform(artifact: Artifact, destination: string, signal: AbortSignal, progress?: (value: DownloadProgress) => void): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(artifact.sha256) || !artifact.urls.length || artifact.urls.some(url => new URL(url).protocol !== 'https:')) throw new Error('ARTIFACT_MANIFEST_INVALID')
    const release = await slot(signal)
    const partial = `${destination}.part`
    const metadata = `${partial}.json`
    try {
      signal.throwIfAborted()
      if (await artifactValid(destination, artifact)) {
        progress?.({ id: artifact.id, received: (await stat(destination)).size, total: artifact.size ?? null, source: 'cache', attempt: 0 })
        return destination
      }
      await mkdir(path.dirname(destination), { recursive: true })
      const identity = JSON.stringify([artifact.sha256, artifact.size ?? null])
      if (await readFile(metadata, 'utf8').catch(() => '') !== identity) {
        await rm(partial, { force: true }); await rm(partial + '.restart', { force: true }); await writeFile(metadata, identity)
      }
      let last: unknown = new Error('DOWNLOAD_FAILED')
      const sources = [...new Set(artifact.urls)].map(url => ({ url, attempt: 1, ready: 0 }))
      const mirroredModel = sources.length > 1 && /\.(?:ckpt|th|onnx|gguf|safetensors)$/i.test(artifact.filename)
      while (sources.length) {
        const { url, attempt, ready } = sources.shift()!
        signal.throwIfAborted()
        const wait = ready - Date.now()
        if (wait > 0) await delay(wait, undefined, { signal })
        const started = Date.now()
        try {
          await recoverRestart(partial, artifact)
          if (!await artifactValid(partial, artifact)) {
            const quickSwitch = mirroredModel && attempt === 1
            await this.transfer(artifact, url, partial, signal, attempt, quickSwitch, progress)
            if (!await artifactValid(partial, artifact)) {
              await rm(partial, { force: true }); throw new Error(`ARTIFACT_HASH_MISMATCH:${artifact.id}`)
            }
          }
          await rename(partial, destination)
          await rm(metadata, { force: true })
          progress?.({ id: artifact.id, received: (await stat(destination)).size, total: artifact.size ?? null, source: new URL(url).hostname, attempt })
          this.record(artifact, url, attempt, 'verified', undefined, Date.now() - started)
          return destination
        } catch (error) {
          this.record(artifact, url, attempt, signal.aborted ? 'paused' : String(error), error, Date.now() - started)
          signal.throwIfAborted(); last = error
          if (/ENOSPC|EACCES|EPERM|EROFS/.test(String(error))) throw error
          if (attempt >= 2 || !downloadRetryable(error)) continue
          const retry = { url, attempt: 2, ready: Date.now() + downloadRetryDelay(error) }
          // A 429 or timeout on a large checkpoint must not block an available
          // upstream. Respect each host's Retry-After if both sources fail.
          if (mirroredModel) {
            sources.push(retry)
            sources.sort((a, b) => a.ready - b.ready)
          } else sources.unshift(retry)
        }
      }
      throw new DiagnosticError(errorEvidence(last).code, errorEvidence(last).message, { component: artifact.id, artifactSha256: artifact.sha256, attempts: this.attempts.filter(item => item.id === artifact.id).slice(-12) }, last)
    } finally { release() }
  }
  private async transfer(artifact: Artifact, url: string, partial: string, signal: AbortSignal, attempt: number, quickSwitch: boolean, progress?: (value: DownloadProgress) => void): Promise<void> {
    const controller = new AbortController()
    const abort = (): void => controller.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const connect = quickSwitch ? Math.min(this.timing.connect, 5_000) : this.timing.connect
    const idle = quickSwitch ? Math.min(this.timing.idle, 15_000) : this.timing.idle
    let timer = setTimeout(() => controller.abort(new Error('DOWNLOAD_CONNECT_TIMEOUT')), connect)
    const armIdle = (): void => { clearTimeout(timer); timer = setTimeout(() => controller.abort(new Error('DOWNLOAD_IDLE_TIMEOUT')), idle) }
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      signal.throwIfAborted()
      let offset = await stat(partial).then(info => info.size).catch(() => 0)
      if (artifact.size !== undefined && offset >= artifact.size) { await rm(partial, { force: true }); offset = 0 }
      const response = await this.fetcher(url, { signal: controller.signal, headers: { 'Accept-Encoding': 'identity', ...(offset ? { Range: `bytes=${offset}-` } : {}) } })
      armIdle()
      if (response.status === 416) { await response.body?.cancel(); await rm(partial, { force: true }); throw new Error('DOWNLOAD_RANGE_INVALID') }
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        const retry = response.headers.get('retry-after')
        const retryAfterMs = retry ? /^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - Date.now()) : 0
        throw new DiagnosticError(`DOWNLOAD_HTTP_${response.status}`, `DOWNLOAD_HTTP_${response.status}`, { httpStatus: response.status, source: new URL(url).hostname, retryAfterMs })
      }
      reader = response.body.getReader()
      controller.signal.addEventListener('abort', () => { void reader?.cancel(controller.signal.reason).catch(() => {}) }, { once: true })
      if (/text\/html/i.test(response.headers.get('content-type') ?? '')) throw new Error('DOWNLOAD_UNEXPECTED_HTML')
      let output = partial
      if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
        if (!range || Number(range[1]) !== offset || Number(range[2]) < offset || Number(range[2]) >= Number(range[3]) || (artifact.size !== undefined && Number(range[3]) !== artifact.size)) throw new Error('DOWNLOAD_RANGE_INVALID')
      } else { if (offset) output = partial + '.restart'; offset = 0 }
      handle = await open(output, offset ? 'a' : 'w')
      let received = offset
      const limit = artifact.size ?? 512 * 1024 * 1024
      while (true) {
        controller.signal.throwIfAborted()
        const next = await reader.read()
        controller.signal.throwIfAborted()
        if (next.done) break
        signal.throwIfAborted(); armIdle()
        received += next.value.byteLength
        if (received > limit) throw new Error('DOWNLOAD_TOO_LARGE')
        // FileHandle.write can write fewer bytes than requested.
        let written = 0
        while (written < next.value.byteLength) written += (await handle.write(next.value, written, next.value.byteLength - written)).bytesWritten
        progress?.({ id: artifact.id, received, total: artifact.size ?? null, source: new URL(url).hostname, attempt })
      }
      await handle.sync()
      if (artifact.size !== undefined && received !== artifact.size) throw new Error('DOWNLOAD_INCOMPLETE')
      if (output !== partial) {
        await handle.close(); handle = undefined
        if (!await artifactValid(output, artifact)) { await rm(output, { force: true }); throw new Error(`ARTIFACT_HASH_MISMATCH:${artifact.id}`) }
        await rename(output, partial)
      }
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason ?? error
      throw error
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort)
      controller.abort(); await reader?.cancel().catch(() => {}); await handle?.close()
    }
  }
}

/** Cancel failed-batch siblings and wait for their file handles before repair. */
export async function downloadBatch<T>(items: T[], signal: AbortSignal, work: (item: T, signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  let failure: unknown
  await Promise.all(items.map(async item => {
    try { await work(item, combined) } catch (error) { failure ??= error; controller.abort(error) }
  }))
  signal.throwIfAborted()
  if (failure !== undefined) throw failure
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.part`
  try { await writeFile(temporary, JSON.stringify(value, null, 2), 'utf8'); await rename(temporary, file) }
  finally { await rm(temporary, { force: true }) }
}
