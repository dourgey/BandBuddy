import type { RealtimeMix, RealtimeSeparationApi } from '@shared/realtime-separation.js'

// Only this page edits the mix. Session and performance events can contain an
// older copy, so seed from the first snapshot and keep controls independent.
export function createRealtimeMix(api: RealtimeSeparationApi, initial: RealtimeMix, onToast: (message: string) => void) {
  const listeners = new Set<() => void>()
  let current = initial
  let confirmed = initial
  let pending: RealtimeMix | null = null
  let frame: number | null = null
  let sending = false
  let closed = false

  function publish(next: RealtimeMix): void {
    current = next
    listeners.forEach(listener => listener())
  }

  // Send the leading change immediately. While dragging, retain just the most
  // recent mix until both the next frame and the IPC reply.
  function send(): void {
    if (!pending || sending || frame !== null || closed) return
    const sent = pending
    pending = null
    sending = true
    frame = requestAnimationFrame(() => { frame = null; send() })
    void api.mix(sent).then(() => {
      confirmed = sent
    }).catch(error => {
      if (closed) return
      if (!pending) publish(confirmed)
      onToast(String(error))
    }).finally(() => {
      sending = false
      send()
    })
  }

  function flush(): void {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    send()
  }

  return {
    get: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    change(next: RealtimeMix, immediate = false) {
      if (closed || next === current) return
      pending = next
      publish(next)
      if (immediate) flush()
      else send()
    },
    flush,
    dispose() {
      closed = true
      if (frame !== null) cancelAnimationFrame(frame)
      // Queue the trailing value before stop(), even if an earlier IPC reply
      // is still in transit. Electron delivers both calls in issue order.
      if (pending) void api.mix(pending).catch(error => onToast(String(error)))
      pending = null
      listeners.clear()
    }
  }
}

export type RealtimeMixController = ReturnType<typeof createRealtimeMix>
