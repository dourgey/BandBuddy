import { lstat, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { BandBuddyDatabase } from './database.js'

// session.json already exists by the time capture starts. An interrupted
// metadata update must leave the previous, valid copy available on disk.
export async function saveRecordingJournal(folder: string, name: 'session.json' | 'publish.json', data: unknown): Promise<void> {
  const partial = path.join(folder, `.${name}.${randomUUID()}.tmp`)
  try {
    await writeFile(partial, JSON.stringify(data), { flag: 'wx', flush: true })
    await rename(partial, path.join(folder, name))
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {})
    throw error
  }
}

// Only inspect real directories inside a managed song. In particular, a
// moved library must never use the absolute capture path from session.json.
export async function managedDirectory(folder: string): Promise<boolean> {
  const entry = await lstat(folder).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!entry) return false
  if (!entry.isDirectory()) throw new Error('RECORDING_DIRECTORY_INVALID')
  return true
}

export async function managedCapture(file: string): Promise<boolean> {
  const entry = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!entry) return false
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('RECORDING_CAPTURE_INVALID')
  return true
}

interface RecoveryScan {
  database: BandBuddyDatabase
  signal: AbortSignal
  busy(): boolean
  // A normal open may have completed while this song was waiting.
  directory(id: string): string | null
  recover(id: string): Promise<void>
  failed(id: string, error: unknown): void
}

/** Every practice capture requires a persisted recording track. Read just
 * its indexed song id, in bounded pages. Do not load any takes, peaks or
 * complete song lists while discovering interrupted sessions. */
export async function scanRecordingSessions(scan: RecoveryScan): Promise<void> {
  const pause = (ms: number) => delay(ms, undefined, { signal: scan.signal, ref: false })
  await pause(4_000)
  const page = scan.database.sqlite.prepare(`
    SELECT DISTINCT song_id FROM recording_tracks
    WHERE song_id > ? ORDER BY song_id LIMIT 32
  `)
  let cursor = ''
  while (!scan.signal.aborted) {
    while (scan.busy()) await pause(1_000)
    const rows = page.all(cursor) as { song_id: string }[]
    if (!rows.length) return
    for (const { song_id: id } of rows) {
      scan.signal.throwIfAborted()
      while (scan.busy()) await pause(1_000)
      try {
        const song = scan.directory(id)
        if (song) {
          const sessions = path.join(song, '.recording-sessions')
          if (await managedDirectory(song) && await managedDirectory(sessions)
            && (await readdir(sessions, { withFileTypes: true })).some(entry => entry.isDirectory())) {
            while (scan.busy()) await pause(1_000)
            if (!scan.signal.aborted) await scan.recover(id)
          }
        }
      } catch (error) {
        if (scan.signal.aborted) return
        scan.failed(id, error)
      }
      cursor = id
      await pause(40)
    }
  }
}
