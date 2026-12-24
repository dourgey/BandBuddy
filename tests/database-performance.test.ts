import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BandBuddyDatabase, DATABASE_MIGRATIONS } from '../src/main/database.js'
import type { AppPaths } from '../src/main/paths.js'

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

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function paths(): AppPaths {
  const root = mkdtempSync(path.join(tmpdir(), 'bandbuddy-db-中文 '))
  roots.push(root)
  return { databasePath: path.join(root, 'library.db'), backupRoot: path.join(root, '备份'), defaultLibraryRoot: root, pythonRoot: root, modelRoot: root } as AppPaths
}

describe('migration backups and large-library queries', () => {
  it('restores song EQ after reopening and defaults legacy practice JSON without a migration', () => {
    const locations = paths()
    let database = new BandBuddyDatabase(locations)
    const id = '11111111-1111-4111-8111-111111111111'
    database.sqlite.prepare('INSERT INTO songs(id,title,artist,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, 'EQ 乐曲', '', '2026-10-10', '2026-10-10')
    const legacy = database.getSong(id)!.practice
    const { eq: omitted, ...saved } = legacy
    database.sqlite.prepare('INSERT INTO practice_states(song_id,state_json,updated_at) VALUES (?,?,?)').run(id, JSON.stringify(saved), '2026-10-10')
    const normalized = database.getSong(id)!.practice
    expect(normalized.eq.enabled).toBe(false)
    expect(normalized.eq.graphicGains).toHaveLength(10)
    normalized.eq.enabled = true; normalized.eq.mode = 'parametric'
    normalized.eq.graphicGains[4] = -5.2
    normalized.eq.nodes[0] = { id: 'custom', frequency: 333.3, gainDb: 7.4, q: 3.2 }
    database.savePractice(normalized)
    database.close()
    database = new BandBuddyDatabase(locations)
    expect(database.getSong(id)!.practice.eq).toEqual(normalized.eq)
    expect(database.sqlite.prepare('SELECT MAX(version) AS version FROM schema_version').get()).toMatchObject({ version: DATABASE_MIGRATIONS.length })
    database.close()
  })
  it('backs up committed WAL content only when a migration is required', () => {
    const locations = paths()
    const writer = new DatabaseSync(locations.databasePath)
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    for (let index = 0; index < DATABASE_MIGRATIONS.length - 1; index += 1) {
      writer.exec(DATABASE_MIGRATIONS[index]!)
      writer.prepare('INSERT INTO schema_version VALUES (?, ?)').run(index + 1, '2026-09-22')
    }
    writer.prepare("INSERT INTO songs(id,title,artist,created_at,updated_at) VALUES ('wal-song','WAL 中的乐曲','乐队','2026-09-22','2026-09-22')").run()
    const database = new BandBuddyDatabase(locations)
    const files = readdirSync(locations.backupRoot)
    expect(files).toHaveLength(1)
    expect(database.sqlite.prepare("SELECT library_search_text, updated_at FROM songs WHERE id='wal-song'").get())
      .toEqual({ library_search_text: 'wal 中的乐曲\n乐队', updated_at: '2026-09-22' })
    expect(database.listSongsPage({ query: '  Wal 中的  ' }).total).toBe(1)
    const snapshot = new DatabaseSync(path.join(locations.backupRoot, files[0]!))
    expect(snapshot.prepare("SELECT title FROM songs WHERE id='wal-song'").get()?.title).toBe('WAL 中的乐曲')
    expect(snapshot.prepare('SELECT MAX(version) AS version FROM schema_version').get()?.version).toBe(DATABASE_MIGRATIONS.length - 1)
    snapshot.close()
    database.close()
    writer.close()
    new BandBuddyDatabase(locations).close()
    expect(readdirSync(locations.backupRoot)).toEqual(files)
  })

  it('keeps literal and Unicode substring search current after app edits and independent SQLite writes', () => {
    const locations = paths()
    const database = new BandBuddyDatabase(locations)
    const writer = new DatabaseSync(locations.databasePath)
    try {
      const id = database.createSong({
        title: 'ÉTÉ 100%_中文', artist: 'ΤΕΛΟΣ', sourceRelPath: null, sourceHash: null, sourceFormat: null,
        durationMs: 180000, sampleRate: 44100, channels: 2, artworkRelPath: null, status: 'ready'
      })
      const search = (query: string) => database.listSongsPage({ query }).items.map(song => song.id)
      expect(search('  été 100%_中  ')).toEqual([id])
      expect(search('中文\nτελος')).toEqual([id])
      expect(search('100%中')).toEqual([])
      database.updateSong(id, { title: 'Morning', favorite: true })
      expect(search('été')).toEqual([])
      expect(database.listSongs('MORNING', 'favorite').map(song => song.id)).toEqual([id])
      writer.prepare('UPDATE songs SET artist = ? WHERE id = ?').run('乐队 52', id)
      expect(search('τελος')).toEqual([])
      expect(search('乐队 52')).toEqual([id])
      const before = database.sqlite.prepare('SELECT total_changes() AS n').get()
      expect(search('乐队 52')).toEqual([id])
      expect(database.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(before)
      expect(database.listSongsPage({ query: '乐队 52', offset: 1 })).toMatchObject({ total: 1, offset: 1, items: [] })
      writer.prepare('DELETE FROM songs WHERE id = ?').run(id)
      expect(search('52')).toEqual([])
    } finally {
      writer.close()
      database.close()
    }
  })

  it('matches reference sorting and totals for each filter, including ties and out-of-range pages', () => {
    const database = new BandBuddyDatabase(paths())
    try {
      const songs = [
        ['b', 'queued', 1, '2026-10-05', '2026-10-01'],
        ['a', 'processing', 1, '2026-10-04', '2026-10-01'],
        ['d', 'ready', 1, '2026-10-02', null],
        ['c', 'blockedRuntime', 0, '2026-10-03', '2026-10-02'],
        ['z', 'failed', 0, '2026-10-05', null]
      ] as const
      const insert = database.sqlite.prepare(`INSERT INTO songs(id,status,favorite,updated_at,last_practiced_at,created_at,title)
        VALUES (?,?,?,?,?,'2026-01-01','曲名')`)
      for (const row of songs) insert.run(...row)
      for (const [filter, ids] of [
        ['all', ['z', 'c', 'd', 'a', 'b']], ['favorite', ['d', 'a', 'b']],
        ['processing', ['c', 'a', 'b']], ['recent', ['c', 'a', 'b']]
      ] as const) {
        for (const query of ['', '名']) {
          expect(database.listSongs(query, filter).map(song => song.id)).toEqual(ids)
          for (let offset = 0; offset <= ids.length; offset += 1) {
            const page = database.listSongsPage({ query, filter, limit: 2, offset })
            expect(page.total).toBe(ids.length)
            expect(page.items.map(song => song.id)).toEqual(ids.slice(offset, offset + 2))
          }
        }
      }
    } finally { database.close() }
  })

  it('paginates stable results, preserves Unicode/literal search and reads recent songs independently', () => {
    const database = new BandBuddyDatabase(paths())
    const insert = database.sqlite.prepare('INSERT INTO songs(id,title,artist,favorite,status,created_at,updated_at,last_practiced_at) VALUES (?,?,?,?,?,?,?,?)')
    for (let i = 0; i < 450; i += 1) insert.run(String(i).padStart(4, '0'), i === 2 ? 'ÉTÉ 100%_中文' : `Song ${i}`, '乐队', i % 2, i === 1 ? 'queued' : 'ready', '2026-01-01', '2026-01-01', i === 7 ? '2026-09-22' : null)
    const first = database.listSongsPage({ limit: 80 })
    expect(first.total).toBe(450)
    expect(first.items).toHaveLength(80)
    const second = database.listSongsPage({ offset: 80, limit: 80 })
    expect(second.items.some(item => first.items.some(previous => previous.id === item.id))).toBe(false)
    expect(database.listSongs('été 100%_中文')).toHaveLength(1)
    expect(database.listSongsPage({ filter: 'favorite' }).total).toBe(225)
    expect(database.listSongsPage({ filter: 'processing' }).total).toBe(1)
    expect(database.recentSongs().map(song => song.id)).toEqual(['0007'])
    database.sqlite.prepare("UPDATE songs SET artwork_rel_path = 'cover.jpg' WHERE id = '0007'").run()
    const playbackQuery = vi.spyOn(database.sqlite, 'prepare')
    const playback = database.listPlaybackSongs()
    expect(playbackQuery).toHaveBeenCalledOnce()
    expect(playback.map(song => song.id).slice(0, 80)).toEqual(first.items.map(song => song.id))
    expect(playback[0]).toMatchObject({
      id: '0007', title: 'Song 7', status: 'ready', lastPracticedAt: '2026-09-22',
      artworkUrl: 'bandbuddy-media://song/0007/artwork'
    })
    expect(playback[1]?.artworkUrl).toBeNull()
    expect(playback[0]).not.toHaveProperty('stemTypes')
    expect(database.listPlaybackSongs('0007')).toEqual([playback[0]])
    playbackQuery.mockRestore()
    const prepare = vi.spyOn(database.sqlite, 'prepare')
    expect(database.listSongs()).toHaveLength(450)
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(5)
    prepare.mockRestore()
    database.close()
  })

  it('preserves dormant score jobs without counting or scheduling them', () => {
    const database = new BandBuddyDatabase(paths())
    try {
      const queued = database.createJob('transcribe', null, 'queued', '等待转谱', {})
      const complete = database.createJob('transcribe', null, 'completed', '完成', {})
      expect(database.hasActiveJobs()).toBe(false)
      expect(database.nextQueuedJob()).toBeNull()
      const next = database.createJob('export', null, 'queued', '导出', {})
      expect(database.nextQueuedJob()?.id).toBe(next)
      expect(database.listTaskSummaries().map(job => job.id)).toEqual([next])
      database.clearFinishedJobs()
      expect(database.getJob(complete)?.status).toBe('completed')
      expect(database.getJob(queued)?.status).toBe('queued')
    } finally { database.close() }
  })

  it('keeps all active tasks ahead of bounded history without exposing worker payloads', () => {
    const database = new BandBuddyDatabase(paths())
    try {
      database.sqlite.prepare("INSERT INTO songs(id,title,created_at,updated_at) VALUES ('song','歌曲','now','now')").run()
      const queued = database.createJob('separate', 'song', 'queued', '等待', { sourceRelPath: 'private.wav' })
      const waitingScore = database.createJob('transcribe', null, 'blockedRuntime', '等待转谱', {})
      expect(database.hasBlockedSeparationJobs()).toBe(false)
      const blocked = database.createJob('guitarSplit', 'song', 'blockedRuntime', '等待细分', {})
      const cancelling = database.createJob('export', 'song', 'cancelling', '正在取消', {})
      const older = database.createJob('separate', 'song', 'completed', '完成', {})
      const newer = database.createJob('separate', 'song', 'failed', '失败', {})
      database.sqlite.exec("UPDATE jobs SET created_at = 'same'")
      expect(database.hasBlockedSeparationJobs()).toBe(true)
      expect(database.activeSongJobIds('song').sort()).toEqual([queued, blocked, cancelling].sort())
      expect(database.listTaskSummaries(waitingScore)).toEqual([])
      const active = [cancelling, blocked, queued]
      expect(database.listTaskSummaries(undefined, true).map(j => j.id)).toEqual(active)
      expect(database.listTaskSummaries(undefined, false, 1).map(j => j.id)).toEqual([...active, newer])
      expect(database.listTaskSummaries().map(j => j.id)).toEqual([newer, older, ...active])
      const [job] = database.listTaskSummaries(queued)
      expect(job).toMatchObject({ id: queued, songTitle: '歌曲' })
      expect(job).not.toHaveProperty('payload')
      expect(JSON.stringify(job)).not.toContain('private.wav')
    } finally { database.close() }
  })
})
