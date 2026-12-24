/*
 * pnpm exec vitest run --config scripts/benchmarks/desktop-sqlite.config.ts --reporter verbose
 * 5000 songs in a new temporary SQLite database, 55000 stems, 15000 jobs,
 * one active task. No user data, microphone or real media is opened.
 * Measures main process functions. Excludes Electron IPC and drawing.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { afterEach, expect, it, vi } from 'vitest'
import { STEM_ORDER } from '@shared/domain.js'
import { BandBuddyDatabase } from '../../src/main/database.js'
import { databaseNeedsPreparation } from '../../src/main/database-preparation.js'
import { RecordingService } from '../../src/main/recording.js'
import { AppPaths } from '../../src/main/paths.js'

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

vi.mock('electron', () => ({ app: { isPackaged: false }}))
it("measures one isolated 5000-song SQLite library", async () => {
  const dir = paths()
  const database = new BandBuddyDatabase(dir)
  const db = database.sqlite
  try {
    const song = db.prepare("INSERT INTO songs(id,title,artist,duration_ms,status,progress,active_separation_id,created_at,updated_at,last_practiced_at) VALUES (?,?,?,180000,'ready',1,?,?,?,?)")
    const separation = db.prepare("INSERT INTO separation_runs(id,song_id,model_name,model_revision,device,status,created_at,completed_at) VALUES (?,?,'htdemucs_6s','benchmark','cpu','completed',?,?)")
    const stem = db.prepare('INSERT INTO stems(id,song_id,separation_id,type,rel_path,duration_ms,sample_rate,channels) VALUES (?,?,?,?,?,180000,44100,2)')
    const job = db.prepare("INSERT INTO jobs(id,song_id,type,status,phase,progress,created_at,finished_at,payload_json) VALUES (?,?,?,?,'已完成',1,?,?,?)")
    let lastJob = '', lastSong = ''
    db.transaction(()=>{
      for (let index = 0; index < 5000; index++) {
        const id = lastSong = randomUUID(), run = randomUUID(), date = new Date(1_750_000_000_000 + index * 1000).toISOString()
        song.run(id, '基准曲目 '+String(index).padStart(6, '0'), 'Artist '+index % 40, run, date, date, index % 3 === 0 ? date : null)
        separation.run(run, id, date, date)
        for (const type of STEM_ORDER) stem.run(randomUUID(), id, run, type, id+'/'+type+'.flac')
        for (const type of ['separate','guitarSplit','vocalSplit']) job.run(lastJob = randomUUID(), id, type,
          index === 4999 && type === 'vocalSplit' ? 'queued' : 'completed',date,date,JSON.stringify({sourceRelPath:id+'/source.wav',baseSeparationId:run,storageFormat:'flac24',modelId:'mel-karaoke-aufr33-viperx'}))
      }
    })()
    console.log('sqlite', db.prepare('select sqlite_version() as version').get(), 'counts', db.prepare('select (select count(*) from songs) songs, (select count(*) from stems) stems,(select count(*) from jobs) jobs').get())
    const perf = (name: string, fn: () => unknown, count = 21) => {
      const result = fn() // One untimed warm-up.
      const bytes = Buffer.byteLength(JSON.stringify(result) ?? '')
      const times: number[] = []
      for (let k = 0; k < count; k++) {
        const start = performance.now()
        fn()
        times.push(performance.now() - start)
      }
      times.sort((a, b) => a - b)
      console.log(name, {
        medianMs: +times[Math.floor(count / 2)]!.toFixed(3),
        p95Ms: +times[Math.ceil(count * 0.95) - 1]!.toFixed(3), count, bytes
      })
    }

    // The previous recovery path loaded every song summary and then every song
    // detail before opening the first track. Replay that access pattern against
    // the current DB so both paths share the same indexes and data.
    const service = (store: BandBuddyDatabase) => new RecordingService(
      Object.create(AppPaths.prototype), store, {} as never,
      { onEvent() {} } as never, { warn() {} } as never, () => {}, () => {}, () => {}
    )
    const all = database.listPlaybackSongs()
    expect(all).toHaveLength(5000)
    for (const { id } of all) mkdirSync(path.join(dir.defaultLibraryRoot, id))
    const current = service(database)
    const openTimes: number[] = []
    for (const { id } of all.slice(0, 31)) {
      const start = performance.now()
      await current.ensureSongRecovered(id)
      openTimes.push(performance.now() - start)
    }
    console.log('recoveryFirstMs', openTimes.shift())
    openTimes.sort((a, b) => a - b)
    console.log('recoveryPerSong', {
      medianMs: (openTimes[14]! + openTimes[15]!) / 2, p95Ms: openTimes[28], count: openTimes.length
    })
    const legacy = service({
      getSettings: () => database.getSettings(),
      listPlaybackSongs: () => database.listSongs(),
      getRecordingTakes: (id: string) => database.getSong(id)!.recordingTakes
    } as BandBuddyDatabase)
    for (let iteration = 0; iteration < 3; iteration++) {
      const start = performance.now()
      await legacy.recoverInterruptedSessions()
      console.log('recoveryFullScanMs', { iteration, durationMs: performance.now() - start })
    }


    perf('listJobBlocked', () => database.listJobs().some(job => job.status === 'blockedRuntime'), 11)
    perf('checkBlockedDB', () => database.hasBlockedSeparationJobs())
    perf('songsAll', () => database.listSongs(), 7)
    perf('listPlaybackSongs', () => database.listPlaybackSongs())
    perf('tasksAll', () => database.listTaskSummaries(), 11)
    perf('listTaskSummariesActiveOnly', () => database.listTaskSummaries(undefined, true))
    perf('listTaskSummariesHistory100', () => database.listTaskSummaries(undefined, false, 100))
    perf('page50', () => database.listSongsPage({ limit: 50 }))
    perf('page50recent', () => database.listSongsPage({ limit: 50, filter: 'recent' }))
    perf('search50', () => database.listSongsPage({ limit: 50, query: 'artist 35' }))
    perf('getSong', () => database.getSong(lastSong))
    perf('getJob', () => database.listTaskSummaries(lastJob))
    perf('nextQueuedJob', () => database.nextQueuedJob())
    perf('startupProbe', () => databaseNeedsPreparation(dir))
  } finally { database.close() }
}, 120000)
