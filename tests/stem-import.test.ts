import { mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImportService } from '../src/main/imports.js'
import { BandBuddyDatabase } from '../src/main/database.js'
import { JobScheduler } from '../src/main/jobs.js'
import { AppPaths } from '../src/main/paths.js'
import { importStemsSchema } from '@shared/ipc.js'
vi.mock('electron', () => ({ dialog: {}, shell: {}, Notification: { isSupported: () => false } }))
vi.mock('better-sqlite3', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  class TestDatabase extends DatabaseSync {
    pragma(sql: string) { this.exec(`PRAGMA ${sql}`) }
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

describe('library imports', () => {
  let root = ''
  let database: BandBuddyDatabase | undefined
  afterEach(async () => {
    database?.close()
    database = undefined
    if (root) await rm(root, { recursive: true, force: true })
  })
  async function setup(durations = [1000, 1000]) {
    root = await mkdtemp(path.join(tmpdir(), 'stem-import-'))
    const files = [{ path: path.join(root, 'vocals.wav'), type: 'vocals' as const, name: '人声' }, { path: path.join(root, 'guitar.wav'), type: 'guitar' as const, name: '吉他 · 左声道' }]
    for (const file of files) await writeFile(file.path, 'audio')
    database = new BandBuddyDatabase({ databasePath: ':memory:', defaultLibraryRoot: root, modelRoot: root, pythonRoot: root, backupRoot: root })
    const media = {
      toolsReady: () => true,
      probe: vi.fn(async () => ({ durationMs: durations.shift() ?? 1000, sampleRate: 44100, channels: 2 })),
      extractArtwork: vi.fn(async () => false)
    }
    const runtime = { ensureDetected: vi.fn(async () => ({ status: 'ready' })) }
    const changed = vi.fn(); const kick = vi.fn()
    const paths = Object.create(AppPaths.prototype) as AppPaths
    const service = new ImportService(paths, database, media as never, runtime as never, { info: vi.fn(), warn: vi.fn() } as never, changed, kick)
    return { service, files, database, media, runtime, paths, changed, kick }
  }
  it('queues normalization without requiring a separation runtime and preserves custom names', async () => {
    const { service, files, database, changed, kick } = await setup()
    const result = await service.importStems({ files, title: '乐队排练' })
    expect(database.getSongRow(result.songId!)).toMatchObject({ source_format: 'existing-stems', title: '乐队排练', source_rel_path: null })
    expect(database.getJob(result.jobId!)).toMatchObject({
      type: 'normalizeStems', songId: result.songId,
      payload: { files: [{ name: '人声' }, { name: '吉他 · 左声道' }] }
    })
    expect(await readFile(path.join(root, result.songId!, 'source-stems', 'guitar.wav'), 'utf8')).toBe('audio')
    expect(changed).toHaveBeenCalledOnce(); expect(kick).toHaveBeenCalledOnce()
  })
  it('asks for padding before creating a song when durations differ', async () => {
    const { service, files, database } = await setup([1000, 2200])
    expect(await service.importStems({ files })).toMatchObject({ songId: null, needsPadding: true, durationDifferenceMs: 1200 })
    expect(database.listSongs()).toEqual([])
  })
  it.each(['source', 'stems'])('rolls back the %s copy, defaults and song when queue creation fails', async mode => {
    const { service, files, database, changed, kick } = await setup()
    vi.spyOn(database, 'createJob').mockImplementation(() => { throw new Error('database full') })
    await expect(mode === 'stems' ? service.importStems({ files }) : service.importSource({ filePath: files[0]!.path })).rejects.toThrow('database full')
    expect(database.listSongs()).toEqual([])
    expect(database.sqlite.prepare('SELECT count(*) AS n FROM practice_states').get()).toMatchObject({ n: 0 })
    expect(database.sqlite.prepare('SELECT count(*) AS n FROM track_states').get()).toMatchObject({ n: 0 })
    expect(changed).not.toHaveBeenCalled()
    expect(kick).not.toHaveBeenCalled()
    expect((await readdir(root)).sort()).toEqual(['guitar.wav', 'vocals.wav'])
  })
  it('cleans up a failed probe without touching the selected source file', async () => {
    const { service, files, media } = await setup()
    media.probe.mockRejectedValueOnce(new Error('bad audio'))
    await expect(service.importSource({ filePath: files[0]!.path })).rejects.toThrow('bad audio')
    expect((await readdir(root)).sort()).toEqual(['guitar.wav', 'vocals.wav'])
    expect(await readFile(files[0]!.path, 'utf8')).toBe('audio')
  })
  it('deduplicates overlapping imports, permits explicit copies and only counts actual practice', async () => {
    const { service, database, runtime, kick } = await setup()
    const filePath = path.join(root, '练习.AAC')
    await writeFile(filePath, 'music')
    let release!: (result: { status: string }) => void
    const gate = new Promise<{ status: string }>(resolve => { release = resolve })
    runtime.ensureDetected.mockImplementation(() => gate)
    const imports = Promise.all([service.importSource({ filePath }), service.importSource({ filePath })])
    await vi.waitFor(() => expect(runtime.ensureDetected).toHaveBeenCalledTimes(2))
    release({ status: 'ready' })
    const results = await imports
    const id = results.find(result => result.songId)!.songId!
    expect(results.find(result => result.duplicate)?.duplicate?.id).toBe(id)
    expect(database.getSong(id)).toMatchObject({ title: '练习', lastPracticedAt: null })
    expect(database.recentSongs()).toEqual([])
    expect(database.listJobs()).toHaveLength(1)
    expect(kick).toHaveBeenCalledOnce()
    expect((await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory())).toHaveLength(1)
    await service.importSource({ filePath, forceDuplicate: true })
    expect(database.listSongs()).toHaveLength(2)
    database.savePractice(database.getSong(id)!.practice)
    expect(database.recentSongs().map(song => song.id)).toEqual([id])
  })
  it.each(['cancel', 'write failure'])('discards unpublished stems after a late %s and reuses the originals on retry', async mode => {
    const { service, database, paths, files } = await setup()
    const { songId, jobId } = await service.importStems({ files })
    const normalize = vi.fn(async (_input, _temporary, output, _duration, _format, _gain, _frames, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal)
      await writeFile(output, 'converted')
      return { durationMs: 1000, sampleRate: 44100, channels: 2 }
    })
    const generatePeaks = vi.fn(async (_input, output) => {
      await writeFile(output, 'waveform')
      if (mode === 'cancel' && generatePeaks.mock.calls.length === 2) await scheduler.cancel(jobId!)
    })
    const scheduler = new JobScheduler(paths, database, { onChange: vi.fn() } as never, { normalize, generatePeaks } as never,
      { error: vi.fn(), warn: vi.fn() } as never, vi.fn(), vi.fn())
    if (mode === 'write failure') vi.spyOn(database, 'activateSeparation').mockImplementationOnce(() => { throw new Error('database full') })
    scheduler.kick()
    await vi.waitFor(() => expect(scheduler.isBusy()).toBe(false))
    expect(database.getJob(jobId!)?.status).toBe(mode === 'cancel' ? 'cancelled' : 'failed')
    expect(database.getSong(songId!)?.stems).toEqual([])
    const directory = path.join(root, songId!)
    expect(await readdir(path.join(directory, '.tasks'))).toEqual([])
    if (mode === 'write failure') expect(await readdir(path.join(directory, 'versions'))).toEqual([])
    expect(await readFile(path.join(directory, 'source-stems', 'guitar.wav'), 'utf8')).toBe('audio')
    scheduler.retry(jobId!)
    await vi.waitFor(() => expect(scheduler.isBusy()).toBe(false))
    await scheduler.shutdown()
    expect(database.getJob(jobId!)?.status).toBe('completed')
    expect(database.getSong(songId!)?.stems).toHaveLength(2)
    expect(await readdir(path.join(directory, 'versions'))).toHaveLength(1)
  })
  it('rejects duplicate slots, blank names and fewer than two files at the IPC boundary', () => {
    const file = { path: '/tmp/guitar.wav', type: 'guitar', name: '吉他' }
    expect(importStemsSchema.safeParse({ files: [file] }).success).toBe(false)
    expect(importStemsSchema.safeParse({ files: [file, file] }).success).toBe(false)
    expect(importStemsSchema.safeParse({ files: [file, { ...file, type: 'vocals', name: '  ' }] }).success).toBe(false)
    expect(importStemsSchema.safeParse({ files: [file, { ...file, type: 'vocals', name: '主唱' }] }).success).toBe(true)
  })
})
