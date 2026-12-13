import { createInterface } from 'node:readline'
import { spawnSafe, type ProcessResult, type RunProcessOptions } from './process.js'

interface Session {
  key: string
  child: ReturnType<typeof spawnSafe>
  controller: AbortController
  pending?: { line(value: string): void; error(value: string): void; close(code: number): void }
  timer?: NodeJS.Timeout
}

/** One serial CPU batch, with the same process-tree cancellation as finite jobs. */
export class StemBatch {
  private session?: Session
  get warm(): boolean { return !!this.session && !this.session.pending }

  stop(): void {
    const session = this.session
    this.session = undefined
    if (!session) return
    clearTimeout(session.timer)
    session.controller.abort()
  }

  private open(key: string, python: string, script: string, env: NodeJS.ProcessEnv | undefined): Session {
    const controller = new AbortController()
    const child = spawnSafe(python, [script, 'cpu-batch'], {
      env: { ...env, PYTHONIOENCODING: 'utf-8' }, signal: controller.signal
    })
    const s: Session = { key, child, controller }
    createInterface({ input: child.stdout }).on('line', line => s.pending?.line(line))
    createInterface({ input: child.stderr }).on('line', line => s.pending?.error(line))
    child.stdin.on('error', () => controller.abort())
    const closed = (code: number | null) => {
      clearTimeout(s.timer)
      if (this.session === s) this.session = undefined
      s.pending?.close(code || -1)
      s.pending = undefined
    }
    child.once('error', () => closed(-1))
    child.once('close', closed)
    this.session = s
    return s
  }

  run(python: string, script: string, args: string[], options: RunProcessOptions, keep: boolean): Promise<ProcessResult> {
    options.signal?.throwIfAborted()
    const key = JSON.stringify([python, script, args[args.indexOf('--model-root') + 1], options.env?.BANDBUDDY_HEALTH_FINGERPRINT])
    if (this.session?.pending) throw new Error('CPU_BATCH_BUSY')
    if (this.session && this.session.key !== key) this.stop()
    const s = this.session ?? this.open(key, python, script, options.env)
    clearTimeout(s.timer)
    return new Promise(resolve => {
      const start = Date.now()
      let stderr = '', expired = false
      const abort = () => s.controller.abort()
      const timeout = setTimeout(() => { expired = true; abort() }, options.timeoutMs || 3_600_000)
      const done = (code: number) => {
        clearTimeout(timeout)
        options.signal?.removeEventListener('abort', abort)
        s.pending = undefined
        const termination = expired ? 'timeout' : options.signal?.aborted ? 'cancelled' : 'exited'
        resolve({ code: termination === 'exited' ? code : -1, termination, stdout: '', stderr, elapsedMs: Date.now() - start })
        if (this.session !== s) return
        if (!keep || code || termination !== 'exited') {
          this.session = undefined
          s.child.stdin.end()
        } else {
          s.timer = setTimeout(() => { if (this.session === s && !s.pending) this.stop() }, 30_000)
          s.timer.unref()
        }
      }
      s.pending = {
        line(line) {
          let message
          try { message = JSON.parse(line) } catch { options.onStderrLine?.(line); return }
          if (!options.timeoutMs && message?.type === 'progress') timeout.refresh()
          if (message?.type === 'batch-complete' && Number.isInteger(message.code)) done(message.code)
          else options.onStdoutLine?.(line)
        },
        error(line) { stderr = (stderr + line + '\n').slice(-8000); options.onStderrLine?.(line) },
        close: done
      }
      options.signal?.addEventListener('abort', abort, { once: true })
      s.child.stdin.write(JSON.stringify(args) + '\n')
    })
  }
}
