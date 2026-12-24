import { beforeEach, expect, it, vi } from 'vitest'
import { checkEnvironmentStorage } from '../src/main/environment-storage.js'
import { checkStartupStorage } from '../src/main/startup-storage.js'

vi.mock('../src/main/environment-storage.js', () => ({ checkEnvironmentStorage: vi.fn() }))

const probe = vi.mocked(checkEnvironmentStorage)
const paths = { dataRoot: 'data', cacheRoot: 'cache', jobsRoot: 'jobs' }
beforeEach(() => { probe.mockReset() })

function gate() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

it('starts all three independent startup write probes before waiting for their flushes', async () => {
  const pending = gate()
  probe.mockReturnValue(pending.promise)
  const ready = checkStartupStorage(paths)
  expect(probe.mock.calls).toEqual([
    [[{ directory: 'data', bytes: 0, purpose: '曲库数据库与备份' }], 0],
    [[{ directory: 'cache', bytes: 0, purpose: '临时文件与下载缓存' }], 0],
    [[{ directory: 'jobs', bytes: 0, purpose: '任务中间结果' }], 0]
  ])
  pending.resolve()
  await expect(ready).resolves.toBeUndefined()
})

it('waits for pending probe cleanup and reports errors in the original priority order', async () => {
  const data = gate()
  const failed = vi.fn()
  probe.mockReturnValueOnce(data.promise).mockRejectedValueOnce(new Error('cache unavailable')).mockResolvedValueOnce()
  const ready = checkStartupStorage(paths).catch(failed)
  await new Promise(resolve => setImmediate(resolve))
  expect(failed).not.toHaveBeenCalled()
  const failure = new Error('database unavailable')
  data.reject(failure)
  await ready
  expect(failed).toHaveBeenCalledWith(failure)
})
