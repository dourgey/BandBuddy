import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApplicationExit } from '../src/main/application-exit.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function setup() {
  const order: string[] = []
  const work = (name: string) => vi.fn(async () => { order.push(name) })
  const actions = {
    quit: vi.fn(), exit: vi.fn(), begin: vi.fn(), report: vi.fn(),
    keepInTray: vi.fn(() => false), stopForTray: work('tray stop'), hideInTray: vi.fn(),
    capturing: vi.fn(() => false),
    early: { lyrics: work('lyrics'), realtime: work('realtime') },
    audio: { monitor: work('monitor'), rehearsal: work('rehearsal'), recording: work('recording') },
    workers: { analysis: work('analysis'), processes: work('processes') },
    flush: { logs: work('logs') },
    release: { database: vi.fn(() => { order.push('database') }), tray: vi.fn(() => { order.push('tray') }) }
  }
  const lifecycle = new ApplicationExit(actions)
  const close = () => {
    const event = { preventDefault: vi.fn() }
    lifecycle.closeWindow(event)
    return event.preventDefault.mock.calls.length > 0
  }
  // Electron calls before-quit first, then closes each window unless vetoed.
  // No window-all-closed notification is sent on this path.
  actions.quit.mockImplementation(() => {
    const event = { preventDefault: vi.fn() }
    lifecycle.beforeQuit(event)
    if (!event.preventDefault.mock.calls.length && !close()) lifecycle.willQuit()
  })
  return { actions, lifecycle, close, order }
}

it('quits on main window close even with hidden secondary windows, and coalesces repeated close requests', async () => {
  const { actions, close, order } = setup()
  expect(close()).toBe(true)
  expect(close()).toBe(true)
  actions.quit()
  await vi.runAllTimersAsync()
  expect(actions.begin).toHaveBeenCalledOnce()
  expect(actions.stopForTray).not.toHaveBeenCalled()
  expect(order).toEqual(['lyrics', 'realtime', 'monitor', 'rehearsal', 'recording', 'analysis', 'processes', 'logs', 'database', 'tray'])
  expect(actions.exit).not.toHaveBeenCalled()
})

it('hides only for ongoing background work and honors explicit tray exit regardless of the preference', async () => {
  const { actions, close } = setup()
  actions.keepInTray.mockReturnValue(true)
  close()
  close()
  await vi.runAllTimersAsync()
  expect(actions.stopForTray).toHaveBeenCalledOnce()
  expect(actions.hideInTray).toHaveBeenCalledOnce()
  expect(actions.begin).not.toHaveBeenCalled()
  actions.quit()
  await vi.runAllTimersAsync()
  expect(actions.release.tray).toHaveBeenCalledOnce()
  expect(actions.exit).not.toHaveBeenCalled()
})

it('quits instead of hiding an idle window if the last job finished during recording cleanup', async () => {
  const { actions, close } = setup()
  actions.keepInTray.mockReturnValueOnce(true)
  close()
  await vi.runAllTimersAsync()
  expect(actions.hideInTray).not.toHaveBeenCalled()
  expect(actions.release.database).toHaveBeenCalledOnce()
})

it('accepts explicit exit while waiting for tray cleanup and never hides to tray afterwards', async () => {
  const { actions, close } = setup()
  actions.keepInTray.mockReturnValue(true)
  let stopped!: () => void
  actions.stopForTray.mockImplementationOnce(() => new Promise(resolve => { stopped = resolve }))
  close()
  actions.quit()
  stopped()
  await vi.runAllTimersAsync()
  expect(actions.hideInTray).not.toHaveBeenCalled()
  expect(actions.release.tray).toHaveBeenCalledOnce()
})

it('allows a long recording finalization before closing the shared host, decoders and database', async () => {
  const { actions, close } = setup()
  actions.capturing.mockReturnValue(true)
  let saved!: () => void
  actions.audio.rehearsal.mockImplementationOnce(() => new Promise(resolve => { saved = resolve }))
  close()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(actions.audio.recording).not.toHaveBeenCalled()
  expect(actions.workers.processes).not.toHaveBeenCalled()
  expect(actions.release.database).not.toHaveBeenCalled()
  saved()
  await vi.runAllTimersAsync()
  expect(actions.audio.recording).toHaveBeenCalledOnce()
  expect(actions.release.database).toHaveBeenCalledOnce()
  expect(actions.report).not.toHaveBeenCalled()
})

it('continues independently after a synchronous cleanup error, rejected stop and failed database close', async () => {
  const { actions, close } = setup()
  actions.early.lyrics.mockImplementationOnce(() => { throw new Error('destroyed window') })
  actions.audio.monitor.mockRejectedValueOnce(new Error('device disconnected'))
  actions.release.database.mockImplementationOnce(() => { throw new Error('database closed') })
  close()
  await vi.runAllTimersAsync()
  expect(actions.audio.recording).toHaveBeenCalledOnce()
  expect(actions.workers.processes).toHaveBeenCalledOnce()
  expect(actions.release.tray).toHaveBeenCalledOnce()
  expect(actions.report.mock.calls.map(([stage]) => stage)).toEqual(['lyrics', 'monitor', 'database'])
})

it('eventually stops the workers even if a capture never acknowledges its stop request', async () => {
  const { actions, close } = setup()
  actions.capturing.mockReturnValue(true)
  actions.audio.recording.mockImplementationOnce(() => new Promise(() => {}))
  close()
  await vi.advanceTimersByTimeAsync(89_999)
  expect(actions.workers.processes).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(actions.workers.processes).toHaveBeenCalledOnce()
  expect(actions.release.database).toHaveBeenCalledOnce()
  expect(actions.report).toHaveBeenCalledWith('audio shutdown', expect.any(Error))
})

it('bounds unresponsive helpers and releases resources even if a renderer refuses to unload', async () => {
  const { actions, lifecycle } = setup()
  const stuck = () => new Promise<void>(() => {})
  actions.early.realtime.mockImplementationOnce(stuck)
  actions.workers.processes.mockImplementationOnce(stuck)
  actions.flush.logs.mockImplementationOnce(stuck)
  actions.quit.mockImplementation(() => {}) // No will-quit event.
  lifecycle.beforeQuit({ preventDefault: vi.fn() })
  await vi.advanceTimersByTimeAsync(12_000)
  expect(actions.audio.recording).toHaveBeenCalledOnce()
  expect(actions.workers.processes).toHaveBeenCalledOnce()
  expect(actions.quit).toHaveBeenCalledOnce()
  expect(actions.exit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(actions.exit).toHaveBeenCalledOnce()
  lifecycle.willQuit()
  expect(actions.release.database).toHaveBeenCalledOnce()
  expect(actions.release.tray).toHaveBeenCalledOnce()
  expect(actions.report.mock.calls.map(([stage]) => stage)).toEqual(['audio shutdown', 'worker shutdown', 'shutdown logs'])
})
