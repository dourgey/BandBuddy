import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(spawn).mockReset()
  vi.useRealTimers()
})

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 43210, exitCode: null as number | null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn()
  })
  vi.mocked(spawn).mockReturnValueOnce(child as never)
  return child
}

it('closes inherited pipes without targeting the former PID of an exited process', async () => {
  const { spawnSafe, shutdownProcesses } = await import('../src/main/process.js')
  const child = fakeChild()
  spawnSafe('helper', [])
  child.exitCode = 0
  child.emit('exit', 0)
  await shutdownProcesses()
  expect(spawn).toHaveBeenCalledOnce()
  expect(child.kill).not.toHaveBeenCalled()
  expect([child.stdin, child.stdout, child.stderr].every(stream => stream.destroyed)).toBe(true)
})

it('falls back to the managed process handle when Windows tree termination hangs', async () => {
  const { spawnSafe, shutdownProcesses } = await import('../src/main/process.js')
  const child = fakeChild()
  const killer = fakeChild()
  spawnSafe('helper', [], { killGraceMs: 25 })
  child.kill.mockImplementationOnce(() => {
    child.exitCode = 1
    child.emit('close', 1)
  })
  const shutdown = shutdownProcesses()
  expect(spawn).toHaveBeenLastCalledWith(expect.stringMatching(/taskkill\.exe$/i),
    ['/PID', String(child.pid), '/T', '/F'], expect.objectContaining({ windowsHide: true, shell: false }))
  await vi.advanceTimersByTimeAsync(24)
  expect(child.kill).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await shutdown
  killer.emit('exit', 1)
  expect(child.kill).toHaveBeenCalledOnce()
  expect(() => spawnSafe('late-helper', [])).toThrow('APPLICATION_SHUTTING_DOWN')
})
