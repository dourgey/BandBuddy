import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { RehearsalRecordingService } from '../src/main/rehearsal-recording.js'
import type { AudioHostStopResult } from '../src/main/audio-host.js'

afterEach(() => vi.useRealTimers())

function setup(sessionRoot: string) {
  const stop = vi.fn<() => Promise<{ frames: number } | null>>(async () => ({ frames: 100 }))
  const take = { id: 'take' }
  const finalizeSession = vi.fn(async () => take)
  const service: RehearsalRecordingService = Object.assign(Object.create(RehearsalRecordingService.prototype), {
    state: { phase: 'recording' },
    active: { sessionRoot, finalizing: null, cancelled: false },
    emitState: vi.fn(),
    logger: { error: vi.fn() },
    host: { stop },
    finalizeSession
  })
  return { service, stop, take, finalizeSession }
}

it('shares the host stop and finalization across concurrent stop requests', async () => {
  vi.useFakeTimers()
  const { service, stop, take, finalizeSession } = setup('unused')
  const first = service.stop()
  const second = service.stop()
  await vi.advanceTimersByTimeAsync(250)
  expect(await Promise.all([first, second])).toEqual([take, take])
  expect(stop).toHaveBeenCalledOnce()
  expect(finalizeSession).toHaveBeenCalledOnce()
})

it('drains a pending host start during application exit instead of discarding an opening capture', async () => {
  vi.useFakeTimers()
  const { service, stop, finalizeSession } = setup('unused')
  let acknowledge!: () => void
  const opening = new Promise<void>(resolve => { acknowledge = resolve })
  Object.assign(service['active']!, { opening })
  Object.assign(service['state'], { phase: 'preparing' })
  const cancel = vi.spyOn(service, 'cancel')
  const shutdown = service.shutdown(true)
  await vi.advanceTimersByTimeAsync(1000)
  expect(stop).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
  acknowledge()
  await vi.advanceTimersByTimeAsync(250)
  await shutdown
  expect(stop).toHaveBeenCalledOnce()
  expect(finalizeSession).toHaveBeenCalledOnce()
})

it('joins finalization when the host finishes before replying to stop', async () => {
  vi.useFakeTimers()
  const { service, stop, take, finalizeSession } = setup('unused')
  stop.mockImplementationOnce(async () => {
    service['handleHostEvent']({ event: 'finished', data: { frames: 100 } as AudioHostStopResult })
    return null
  })
  const result = service.stop()
  await vi.advanceTimersByTimeAsync(250)
  expect(await result).toEqual(take)
  expect(finalizeSession).toHaveBeenCalledOnce()
})

it('preserves the raw capture when the host does not confirm a stop result', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bb-rehearsal-stop-'))
  try {
    const capture = path.join(root, 'capture.part.wav')
    await writeFile(capture, 'uncommitted recording')
    vi.useFakeTimers()
    const { service, stop } = setup(root)
    stop.mockResolvedValueOnce(null)
    const result = expect(service.stop()).rejects.toThrow('原始录音已保留')
    await vi.advanceTimersByTimeAsync(250)
    await result
    expect(await readFile(capture, 'utf8')).toBe('uncommitted recording')
    expect(service.getState().phase).toBe('failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
