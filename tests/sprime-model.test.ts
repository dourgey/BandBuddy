import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { installSprime, sprimeBytes, sprimeFilename } from '../src/main/sprime-model.js'

it('rejects truncated and incorrect GGUF files without replacing the installed checkpoint', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'bb-sprime-'))
  const model = path.join(folder, sprimeFilename)
  const input = path.join(folder, 'candidate.gguf')
  try {
    await writeFile(model, 'existing')
    await writeFile(input, 'GGUF')
    await expect(installSprime(input, model)).rejects.toThrow('58,031,904')
    await truncate(input, sprimeBytes)
    await expect(installSprime(input, model)).rejects.toThrow('校验失败')
    expect(await readFile(model, 'utf8')).toBe('existing')
    expect((await readdir(folder)).sort()).toEqual(['candidate.gguf', sprimeFilename])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
