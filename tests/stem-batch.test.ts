import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StemBatch } from '../src/main/stem-batch.js'

const batch = new StemBatch()
const roots: string[] = []
afterEach(async () => {
  batch.stop()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 4 })))
})

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'bb-queue-'))
  roots.push(root)
  const script = path.join(root, 'worker.cjs')
  await writeFile(script, `
    const rl = require('node:readline').createInterface({ input: process.stdin })
    rl.on('line', line => {
      const [op, , root] = JSON.parse(line)
      console.log(JSON.stringify({type:'result', pid: process.pid, root}))
      if (op === 'stall') return
      if (op === 'crash') process.exit(2)
      console.log(JSON.stringify({type:'batch-complete', code:0}))
    })`)
  return script
}

it('reuses the same process for a consecutive CPU batch, invalidates a changed model directory and releases on last result', async () => {
  const script = await setup(), replies: { pid: number; root: string }[] = []
  const options = { onStdoutLine: (line: string) => replies.push(JSON.parse(line)) }
  for (const root of ['one', 'one', 'two']) {
    const outcome = await batch.run(process.execPath, script, ['process', '--model-root', root], options, root === 'one')
    expect(outcome.code).toBe(0)
  }
  expect(replies.map(r => r.root)).toEqual(['one', 'one', 'two'])
  expect(replies[1]!.pid).toBe(replies[0]!.pid)
  expect(replies[2]!.pid).not.toBe(replies[0]!.pid)
  expect(batch.warm).toBe(false)
})

it('releases the worker after cancellation, timeout or abnormal exit', async () => {
  const script = await setup()
  const abort = new AbortController()
  const cancelled = await batch.run(process.execPath, script, ['stall'], { signal: abort.signal, onStdoutLine: () => abort.abort() }, true)
  expect(cancelled.termination).toBe('cancelled')
  expect(batch.warm).toBe(false)
  expect((await batch.run(process.execPath, script, ['stall'], { timeoutMs: 200 }, true)).termination).toBe('timeout')
  expect((await batch.run(process.execPath, script, ['crash'], {}, true)).code).toBe(2)
  expect(batch.warm).toBe(false)
}, 15000)
