import type { PracticeState } from '@shared/domain.js'

export type PracticeSaveStatus = 'saved' | 'saving' | 'error'

/** All practice writes share a serial queue, and every pending snapshot owns its song ID. */
export class PracticePersistence {
  private pending = new Map<string, PracticeState>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private statuses = new Map<string, PracticeSaveStatus>()
  private listeners = new Set<() => void>()
  private chain: Promise<void> = Promise.resolve()

  constructor(private readonly write: (snapshot: PracticeState) => Promise<void>) {}

  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getStatus = (songId: string): PracticeSaveStatus => this.statuses.get(songId) ?? 'saved'

  private status(songId: string, status: PracticeSaveStatus): void {
    if (this.getStatus(songId) === status) return
    if (status === 'saved') this.statuses.delete(songId)
    else this.statuses.set(songId, status)
    for (const listener of this.listeners) listener()
  }

  schedule(snapshot: PracticeState, delay = 500): void {
    const songId = snapshot.songId
    // The cloned object doubles as a unique revision, even after deletion.
    this.pending.set(songId, structuredClone(snapshot))
    this.status(songId, 'saving')
    clearTimeout(this.timers.get(songId))
    this.timers.set(songId, setTimeout(() => { void this.flush(songId).catch(() => undefined) }, delay))
  }

  discard(songId: string): void {
    clearTimeout(this.timers.get(songId))
    this.timers.delete(songId)
    this.pending.delete(songId)
    this.status(songId, 'saved')
  }

  flush(songId: string): Promise<void> {
    clearTimeout(this.timers.get(songId)); this.timers.delete(songId)
    if (this.pending.has(songId)) this.status(songId, 'saving')
    const task = this.chain.catch(() => undefined).then(async () => {
      const pending = this.pending.get(songId)
      if (!pending) return
      try {
        await this.write(pending)
        if (this.pending.get(songId) === pending) {
          this.pending.delete(songId)
          this.status(songId, 'saved')
        }
      } catch (error) {
        if (this.pending.get(songId) === pending) this.status(songId, 'error')
        throw error
      }
    })
    this.chain = task
    return task
  }

  async flushAll(): Promise<void> {
    // Queue every song before awaiting a failure. flush still serializes writes.
    const results = await Promise.allSettled(Array.from(this.pending.keys(), id => this.flush(id)))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}
