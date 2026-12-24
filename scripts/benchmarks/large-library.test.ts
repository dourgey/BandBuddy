/*
 * pnpm exec vitest run --config scripts/benchmarks/large-library.config.ts --reporter verbose
 * Measures synchronous database work only, with synthetic metadata and no
 * media, stems, jobs, IPC or rendering. Uses SQLite bundled with Node.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { BandBuddyDatabase, DATABASE_MIGRATIONS } from '../../src/main/database.js'

vi.mock('better-sqlite3', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  class TestDatabase extends DatabaseSync {
    pragma(statement: string): void { this.exec(`PRAGMA ${statement}`) }
    transaction(fn: (...args: unknown[]) => unknown) {
      const run = (...args: unknown[]) => {
        this.exec('BEGIN')
        try { const result = fn(...args); this.exec('COMMIT'); return result }
        catch (error) { this.exec('ROLLBACK'); throw error }
      }
      return Object.assign(run, { deferred: run, immediate: run, exclusive: run })
    }
  }
  return { default: TestDatabase }
})

// Start at the pre-optimization schema, as an existing installation would.
function seed(databasePath: string, count: number): void {
  const db = new DatabaseSync(databasePath)
  try {
    db.exec('BEGIN; CREATE TABLE schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const version = db.prepare("INSERT INTO schema_version VALUES (?, '2026-09-22')")
    for (const [index, migration] of DATABASE_MIGRATIONS.entries()) {
      db.exec(migration)
      version.run(index + 1)
      if (migration.includes('jobs_created_idx')) break
    }
    db.prepare(`
      WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i < ?)
      INSERT INTO songs(id,title,artist,favorite,status,created_at,updated_at,last_practiced_at)
      SELECT printf('00000000-0000-4000-8000-%012d', i), printf('曲目 %06d',i), 'ÉTÉ 乐队 ' || (i % 100),
        i % 17 = 0, CASE WHEN i % 997 = 0 THEN 'processing' ELSE 'ready' END,
        '2025-01-01', strftime('%Y-%m-%dT%H:%M:%fZ', 1750000000 + i, 'unixepoch'),
        CASE WHEN i % 5 = 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 1751000000 + i, 'unixepoch') END
      FROM series
    `).run(count)
    db.exec('COMMIT')
  } finally { db.close() }
}

function medianMs(operation: () => unknown): number {
  // The result check in the caller doubles as the first warmup.
  operation()
  const samples = Array.from({ length: 9 }, () => {
    const start = performance.now()
    operation()
    return performance.now() - start
  })
  return Number(samples.sort((a, b) => a - b)[4]!.toFixed(2))
}

it.each([10_000, 100_000])('measures %i songs with two warmups and nine timed calls', count => {
  const root = mkdtempSync(path.join(tmpdir(), 'bandbuddy-library-'))
  const databasePath = path.join(root, 'library.db')
  let database: BandBuddyDatabase | undefined
  try {
    seed(databasePath, count)
    const originalBytes = statSync(databasePath).size
    const start = performance.now()
    const db = database = new BandBuddyDatabase({ databasePath, backupRoot: path.join(root, 'backup'), defaultLibraryRoot: root, pythonRoot: root, modelRoot: root })
    const openAndMigrateMs = Math.round(performance.now() - start)
    const { currentBytes } = db.sqlite.prepare('SELECT page_count * page_size AS currentBytes FROM pragma_page_count, pragma_page_size').get() as { currentBytes: number }
    const timings: Record<string, number> = {}
    for (const [name, request, total] of [
      ['firstPage', {}, count],
      ['lastPage', { offset: count - 50 }, count],
      ['favorites', { filter: 'favorite' }, Math.floor(count / 17)],
      ['processing', { filter: 'processing' }, Math.floor(count / 997)],
      ['recentPage', { filter: 'recent' }, count / 5],
      ['artist', { query: 'été 乐队 91' }, count / 100],
      ['title', { query: '曲目 000017' }, 1],
      ['noMatch', { query: '无此曲目' }, 0]
    ] as const) {
      const read = () => db.listSongsPage({ limit: 50, ...request })
      expect(read().total).toBe(total)
      timings[name] = medianMs(read)
    }
    expect(db.recentSongs(3)).toHaveLength(3)
    timings.recentThree = medianMs(() => db.recentSongs(3))
    console.log({ count, originalBytes, currentBytes, openAndMigrateMs, medianMs: timings })
  } finally {
    database?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
