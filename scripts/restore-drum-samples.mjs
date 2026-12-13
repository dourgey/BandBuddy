// Restore only the licensed FLAC files pinned by the checked-in manifest.
// The source may be a private local directory or a read-only HTTPS mirror.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../src/renderer/public/woodshed/drums/', import.meta.url))
const { samples } = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'))
const mirror = process.env.BANDBUDDY_DRUM_BASE_URL
const source = process.argv[2]
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
for (const { file, sha256 } of samples) {
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+\.flac$/i.test(file)) throw new Error('Invalid sample name')
  const target = path.join(root, file)
  const existing = await readFile(target).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (existing) {
    if (hash(existing) !== sha256) throw new Error('Local sample differs from manifest: ' + file)
    continue
  }
  let bytes
  if (source) bytes = await readFile(path.join(path.resolve(source), file))
  else if (mirror) {
    const url = new URL(mirror)
    if (url.protocol !== 'https:') throw new Error('The private sample mirror must use HTTPS')
    url.pathname = url.pathname.replace(/\/?$/, '/') + file
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
      .catch(() => { throw new Error('Cannot reach the private sample mirror') })
    if (!response.ok) throw new Error('Sample unavailable: ' + file)
    bytes = Buffer.from(await response.arrayBuffer())
  } else {
    throw new Error('Missing licensed samples. Run node scripts/restore-drum-samples.mjs <FLAC directory> or configure BANDBUDDY_DRUM_BASE_URL.')
  }
  if (hash(bytes) !== sha256) throw new Error('Sample checksum mismatch: ' + file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, bytes, { flag: 'wx' })
}
await import('./verify-drum-samples.mjs')
