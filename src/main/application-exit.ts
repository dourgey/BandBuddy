type Action = () => unknown
type Actions = Record<string, Action>
type CloseEvent = { preventDefault(): void }

interface ExitActions {
  quit(): void
  exit(): void
  keepInTray(): boolean
  stopForTray(): Promise<void>
  hideInTray(): void
  begin(): void
  capturing(): boolean
  early: Actions
  audio: Actions
  workers: Actions
  flush: Actions
  release: Record<string, () => void>
  report(stage: string, error: unknown): void
}

/** The main window owns application lifetime. Lyrics and video windows can
 * outlive it, so waiting for Electron's window-all-closed is insufficient. */
export class ApplicationExit {
  private phase: 'open' | 'draining' | 'ready' | 'closed' = 'open'
  private hiding = false
  private fallback?: NodeJS.Timeout

  constructor(private readonly actions: ExitActions) {}

  private keepInTray(): boolean {
    try { return this.actions.keepInTray() }
    catch (error) { this.actions.report('tray settings', error); return false }
  }

  closeWindow(event: CloseEvent): void {
    if (this.phase === 'ready' || this.phase === 'closed') return
    event.preventDefault()
    if (this.phase !== 'open' || this.hiding) return
    if (!this.keepInTray()) {
      this.actions.quit()
      return
    }
    this.hiding = true
    void this.actions.stopForTray().then(() => {
      if (this.phase !== 'open') return
      if (this.keepInTray()) this.actions.hideInTray()
      else this.actions.quit()
    }).catch(error => this.actions.report('stop before hiding', error))
      .finally(() => { this.hiding = false })
  }

  beforeQuit(event: CloseEvent): void {
    if (this.phase === 'ready' || this.phase === 'closed') return
    event.preventDefault()
    if (this.phase === 'draining') return
    this.phase = 'draining'
    this.actions.begin()
    void this.drain().catch(error => this.actions.report('application shutdown', error)).finally(() => {
      this.phase = 'ready'
      // A renderer that hangs during unload can still prevent will-quit.
      this.fallback = setTimeout(() => {
        this.willQuit()
        this.actions.exit()
      }, 2000)
      this.actions.quit()
    })
  }

  willQuit(): void {
    if (this.phase === 'closed') return
    this.phase = 'closed'
    clearTimeout(this.fallback)
    for (const [name, action] of Object.entries(this.actions.release)) {
      try { action() } catch (error) { this.actions.report(name, error) }
    }
  }

  private async run(name: string, action: Action): Promise<void> {
    try { await action() } catch (error) { this.actions.report(name, error) }
  }

  private async bounded(stage: string, work: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => { this.actions.report(stage, new Error('SHUTDOWN_TIMEOUT')); resolve() }, ms)
    })
    try { await Promise.race([work, timeout]) } finally { clearTimeout(timer) }
  }

  private async drain(): Promise<void> {
    const parallel = (actions: Actions) => Promise.all(Object.entries(actions).map(([name, action]) => this.run(name, action)))
    const recording = this.actions.capturing()
    const early = parallel(this.actions.early)
    // The monitor, rehearsal and song recorder share one audio host. Finish
    // captures before the host shuts down or decoder processes are stopped.
    const audio = async () => {
      for (const [name, action] of Object.entries(this.actions.audio)) await this.run(name, action)
    }
    await this.bounded('audio shutdown', Promise.all([early, audio()]), recording ? 90_000 : 6000)
    await this.bounded('worker shutdown', parallel(this.actions.workers), 5000)
    await this.bounded('shutdown logs', parallel(this.actions.flush), 1000)
  }
}
