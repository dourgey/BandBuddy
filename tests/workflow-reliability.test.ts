import { RehearsalRecordingService } from '../src/main/rehearsal-recording.js'
import { MediaService } from '../src/main/media.js'
import { test, vi, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  rmSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BandBuddyDatabase, DATABASE_MIGRATIONS } from '../src/main/database.js'
import { ExportService, type RenderRequest } from '../src/main/exporter.js'
import { ImportService } from '../src/main/imports.js'
import { AppPaths } from '../src/main/paths.js'
import { JobScheduler } from '../src/main/jobs.js'
import { runProcess } from '../src/main/process.js'
import type { Logger } from '../src/main/logger.js'
import { LEGACY_STEM_ORDER, type StemType, type ExportRequest, type ExportResult } from '../packages/shared/src/domain.js'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  dialog: {},
  Notification: { isSupported: () => false },
}))
vi.mock('better-sqlite3', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  class TestDatabase extends DatabaseSync {
    pragma(sql: string) { this.exec(`PRAGMA ${sql}`) }
    transaction(fn: (...args: unknown[]) => unknown) {
      const run = (...args: unknown[]) => { this.exec('BEGIN'); try { const result = fn(...args); this.exec('COMMIT'); return result } catch (error) { this.exec('ROLLBACK'); throw error } }
      return Object.assign(run, { deferred: run, immediate: run, exclusive: run })
    }
  }
  return { default: TestDatabase }
})

const created = new Set<string>()
afterEach(() => {
  for (const root of created) {
    const resolved = realpathSync(root)
    if (
      path.dirname(resolved) === realpathSync(os.tmpdir()) &&
      /^bb-audit-[\w-]+$/.test(path.basename(resolved))
    ) {
      rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    created.delete(root)
  }
})
const noop = () => {}
const logger = { info: noop, warn: noop, error: noop } as unknown as Logger
const extension = process.platform === 'win32' ? '.exe' : ''
const ffmpeg = path.resolve('resources/bin/ffmpeg' + extension)
function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bb-audit-'))
  created.add(root)
  const paths = Object.assign(Object.create(AppPaths.prototype), {
    databasePath: path.join(root, 'test.db'),
    backupRoot: root,
    defaultLibraryRoot: path.join(root, 'lib'),
    pythonRoot: root,
    modelRoot: root,
    cacheRoot: root,
  })
  mkdirSync(paths.defaultLibraryRoot)
  const db = new BandBuddyDatabase(paths)
  return { root, paths, db }
}
const songData = {
  title: 'Test',
  artist: '',
  sourceRelPath: 'source.wav',
  sourceHash: 'a',
  sourceFormat: 'wav',
  durationMs: 1000,
  sampleRate: 44100,
  channels: 2,
  artworkRelPath: null,
  status: 'ready' as const,
}
function stems(types: readonly StemType[]) {
  return types.map((type) => ({
    type,
    relPath: 'source.wav',
    peaksRelPath: null,
    durationMs: 1000,
    sampleRate: 44100,
    channels: 2,
  }))
}
test.each(['beats-v16', 'index-v16', 'search-v17'])('upgrades %s without losing data or reactivating archived tasks', async history => {
  const { paths, db } = setup()
  db.close()
  const { DatabaseSync } = await import('node:sqlite')
  const legacy = { ...paths, databasePath: path.join(paths.defaultLibraryRoot, 'legacy.sqlite') }
  const old = new DatabaseSync(legacy.databasePath)
  const grid = { bpm: 120, beatOffsetMs: 5, confidence: 1, beatsMs: [5, 505], downbeatsMs: [5] }
  try {
    old.exec('CREATE TABLE schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    for (let i = 0; i < (history === 'search-v17' ? 17 : 16); i++) {
      old.exec(i === 15 && history === 'beats-v16'
        ? 'CREATE TABLE song_beats(song_id TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE, grid_json TEXT NOT NULL)'
        : DATABASE_MIGRATIONS[i]!)
      old.prepare('INSERT INTO schema_version VALUES (?, ?)').run(i + 1, '2026-12-19')
    }
    old.exec(`
      INSERT INTO songs(id,title,created_at,updated_at) VALUES ('one','旧曲库','a','b');
      INSERT INTO score_projects(id,json,updated_at) VALUES ('score','{"name":"existing"}','a');
      INSERT INTO jobs(id,type,status,created_at,score_project_id) VALUES ('archive','transcribe','queued','a','score');
    `)
    if (history === 'beats-v16') old.prepare('INSERT INTO song_beats VALUES (?,?)').run('one', JSON.stringify(grid))
  } finally { old.close() }
  const upgraded = new BandBuddyDatabase(legacy)
  try {
    expect(upgraded.listSongsPage({ query: '旧曲' }).total).toBe(1)
    expect(upgraded.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='jobs_created_idx'").get()).toBeTruthy()
    if (history !== 'beats-v16') upgraded.saveBeatGrid('one', grid)
    expect(upgraded.getSong('one')?.beatGrid).toEqual(grid)
    expect(upgraded.sqlite.prepare("SELECT json FROM score_projects WHERE id='score'").get()).toEqual({ json: '{"name":"existing"}' })
    expect(upgraded.getJob('archive')?.status).toBe('queued')
    expect(upgraded.listTaskSummaries()).toEqual([])
    expect(upgraded.nextQueuedJob()).toBeNull()
    const split = upgraded.createJob('separate', 'one', 'queued', '', {})
    const task = upgraded.createJob('export', 'one', 'queued', '', {})
    expect(upgraded.nextQueuedJob()?.id).toBe(split)
    expect(upgraded.nextQueuedJob(true)?.id).toBe(task)
  } finally { upgraded.close() }
})
test('two queued exports using the same name and mutable mix', async () => {
  const { root, paths, db } = setup()
  try {
    const id = db.createSong(songData)
    db.activateSeparation(
      id,
      db.createJob('separate', id, 'queued', '', {}),
      'test',
      'cpu',
      stems(LEGACY_STEM_ORDER),
    )
    const source = path.join(paths.defaultLibraryRoot, 'source.wav')
    const made = await runProcess(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1:sample_rate=44100',
      source,
    ])
    expect(made.code).toBe(0)
    const service = new ExportService(paths, db, { tool: async () => ffmpeg } as unknown as MediaService, logger, noop, noop)
    const out = path.join(root, 'mix.wav')
    const request: ExportRequest = {
      songId: id,
      kind: 'mix',
      format: 'wav',
      stemTypes: ['vocals'],
      recordingTrackIds: [],
      includeActiveTake: false,
      outputPath: out,
      applyPlaybackRate: false,
      playbackRate: 1,
      applyPitchShift: false,
      pitchSemitones: 0,
      applyLoopRange: false,
      loopStartMs: null,
      loopEndMs: null,
      overwriteMode: 'ask',
    }
    // The .part file is an unrelated pre-existing file in this temporary folder.
    const existingPart = path.join(root, 'mix.part.wav')
    writeFileSync(existingPart, 'unrelated')
    const first = await service.start(request)
    const second = await service.start(request)
    const publish = async (job: ExportResult) => {
      const payload = db.getJob(job.jobId)!.payload as { request: RenderRequest; outputPaths: string[] }
      await service.run(payload.request, payload.outputPaths, new AbortController().signal, noop)
    }
    const mix = db.getSong(id)!.practice
    const volume = () => db.getSong(id)!.practice.masterGainDb
    const initial = volume()
    db.savePractice({ ...mix, masterGainDb: initial - 12 })
    await publish(first)
    const measure = async (file: string) => {
      const data = await runProcess(ffmpeg, [
        '-hide_banner',
        '-i',
        file,
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ])
      return Number(/mean_volume: ([-\d.]+)/.exec(data.stderr)![1]!)
    }
    const firstMean = await measure(first.outputPaths[0]!)
    db.savePractice(mix)
    await publish(second)
    const secondMean = await measure(second.outputPaths[0]!)
    expect(first.outputPaths[0]!).not.toBe(second.outputPaths[0]!)
    expect(readFileSync(existingPart, 'utf8')).toBe('unrelated')
    expect(firstMean).toBeCloseTo(secondMean, 3)
    const late = await service.start({ ...request, outputPath: path.join(root, 'late.wav') })
    writeFileSync(late.outputPaths[0]!, 'external')
    await expect(publish(late)).rejects.toThrow()
    expect(readFileSync(late.outputPaths[0]!, 'utf8')).toBe('external')
    const replacePath = path.join(root, 'replace.wav')
    writeFileSync(replacePath, 'original')
    const replace = await service.start({ ...request, outputPath: replacePath, overwriteMode: 'overwrite' })
    writeFileSync(replacePath, 'changed while queued')
    await expect(publish(replace)).rejects.toThrow('目标文件已变化')
    expect(readFileSync(replacePath, 'utf8')).toBe('changed while queued')
    const pack = await service.start({ ...request, alignedPack: true, kind: 'stems', stemTypes: ['vocals', 'drums'], outputPath: root })
    await publish(pack)
    const manifest = JSON.parse(readFileSync(pack.outputPaths.at(-1)!, 'utf8'))
    expect(manifest.frames).toBe(44100)
    expect(manifest.tracks.map((t: { file: string }) => t.file)).toEqual(pack.outputPaths.slice(0, 2).map(file => path.basename(file)))
    for (const file of pack.outputPaths.slice(0, 2)) {
      const audio = readFileSync(file)
      expect(audio.readUInt32LE(audio.indexOf('data', 32, 'ascii') + 4)).toBe(44100 * 2 * 3)
    }
  } finally { db.close() }
}, 20000)
test('import failure after copy and between DB inserts', async () => {
  for (const failure of ['probe', 'queue', 'stem queue']) {
    const { root, paths, db } = setup()
    try {
      const filePath = path.join(root, 'test.mp3')
      writeFileSync(filePath, 'synthetic bytes')
      if (failure !== 'probe')
        vi.spyOn(db, 'createJob').mockImplementation(() => {
          expect(db.listSongs()).toHaveLength(1)
          throw new Error(failure)
        })
      const service = new ImportService(
        paths,
        db,
        {
          toolsReady: () => true,
          probe: async () => {
            if (failure === 'probe') throw new Error('probe')
            return { ...songData, format: 'mp3' }
          },
          extractArtwork: async () => false,
        } as unknown as MediaService,
        { ensureDetected: async () => ({ status: 'ready' }) } as never,
        logger,
        noop,
        noop,
      )
      if (failure === 'stem queue') {
        const drums = path.join(root, 'drums.wav')
        writeFileSync(drums, 'drums')
        await expect(service.importStems({ files: [
          { path: filePath, name: 'Bass', type: 'bass' },
          { path: drums, name: 'Drums', type: 'drums' }
        ] })).rejects.toThrow(failure)
        expect(readFileSync(drums, 'utf8')).toBe('drums')
      } else {
        await expect(service.importSource({ filePath })).rejects.toThrow(failure)
      }
      expect(readFileSync(filePath, 'utf8')).toBe('synthetic bytes')
      expect(readdirSync(paths.defaultLibraryRoot)).toEqual([])
      expect(db.listSongs()).toHaveLength(0)
      expect(db.listJobs()).toHaveLength(0)
    } finally { db.close() }
  }
})
test('cancellation during the final peak write', async () => {
  const { paths, db } = setup()
  try {
    const id = db.createSong({
      ...songData,
      sourceFormat: 'existing-stems',
      sourceRelPath: null,
      status: 'queued',
    })
    const job = db.createJob('normalizeStems', id, 'queued', '', {
      files: [
        { type: 'vocals', relPath: 'source.wav', name: 'v' },
        { type: 'drums', relPath: 'drums.wav', name: 'd' },
      ],
      targetDurationMs: 1000,
    })
    let stateDuring, hasSignal
    const media = {
      normalize: async (...args: unknown[]) => {
        hasSignal = !!args[7]
        writeFileSync(String(args[2]), 'synthetic')
        return songData
      },
      generatePeaks: async (_: string, output: string) => {
        writeFileSync(output, '{}')
        if (output.endsWith('drums.peaks.json')) {
          await scheduler.cancel(job)
          stateDuring = db.getJob(job)!.status
        }
      },
    }
    const scheduler = new JobScheduler(paths, db, { onChange: noop } as never, media as unknown as MediaService, logger, noop, noop)
    scheduler.kick()
    await vi.waitFor(() => expect(scheduler.isBusy()).toBe(false))
    expect(hasSignal).toBe(true)
    expect(stateDuring).toBe('cancelling')
    expect(db.getJob(job)!.status).toBe('cancelled')
    expect(db.getActiveStemFiles(id)).toHaveLength(0)
  } finally { db.close() }
})
test('rehearsal session reappearing after DB commit but before cleanup', async () => {
  const { paths, db } = setup()
  try {
    const rid = db.createRehearsal('Synthetic rehearsal').id
    const track = db.createRehearsalRecordingTrack(rid)
    const revision = db.getOrCreateRehearsalRevision(rid, 'fixture', { name: 'fixture', items: [], songs: [], totalDurationMs: 1000 })
    const id = randomUUID()
    const dir = paths.rehearsalDirectory(paths.defaultLibraryRoot, rid)
    const sessionRoot = path.join(dir, '.recording-sessions', id)
    const capturePath = path.join(sessionRoot, 'capture.wav')
    mkdirSync(sessionRoot, { recursive: true })
    const rate = 44100
    const data = Buffer.alloc(44 + 4 * rate)
    data.write('RIFF', 0)
    data.writeUInt32LE(data.length - 8, 4)
    data.write('WAVEfmt ', 8)
    data.writeUInt32LE(16, 16)
    data.writeUInt16LE(3, 20)
    data.writeUInt16LE(1, 22)
    data.writeUInt32LE(rate, 24)
    data.writeUInt32LE(rate * 4, 28)
    data.writeUInt16LE(4, 32)
    data.writeUInt16LE(32, 34)
    data.write('data', 36)
    data.writeUInt32LE(rate * 4, 40)
    for (let i = 0; i < rate; i++)
      data.writeFloatLE(0.05 * Math.sin((i * 2 * Math.PI * 440) / rate), 44 + 4 * i)
    writeFileSync(capturePath, data)
    writeFileSync(
      path.join(sessionRoot, 'session.json'),
      JSON.stringify({
        version: 1,
        id,
        rehearsalId: rid,
        recordingTrackId: track.id,
        revisionId: revision.id,
        timelineFingerprint: revision.fingerprint,
        capturePath,
        backingPath: path.join(sessionRoot, 'backing.wav'),
        startPositionMs: 0,
        endPositionMs: 1000,
        preRollBeats: 0,
        preRollBpm: 120,
        host: null,
        createdAt: new Date().toISOString(),
        device: {
          settings: { ...db.getSettings().recordingAudio, inputChannels: [1] },
          backend: 'wasapi-shared',
          input: { name: 'in', id: 'in' },
          output: { name: 'out', id: 'out' },
          sampleRate: rate,
          bufferFrames: 128,
          splitDevices: false,
          deviceAlignmentOffsetMs: 0,
        },
      }),
    )
    const media = Object.assign(Object.create(MediaService.prototype), {
      tool: async (name: string) => path.resolve('resources/bin', name + extension),
    })
    const service = () =>
      new RehearsalRecordingService(
        paths,
        db,
        media,
        { onEvent: noop } as never,
        logger,
        () => false,
        noop,
        noop,
        noop,
      )
    // Let the real transaction finish, then interrupt before the session directory is removed.
    const commit = db.createRehearsalRecordingTake.bind(db)
    const interrupt = vi.spyOn(db, 'createRehearsalRecordingTake').mockImplementationOnce((input) => {
      commit(input)
      throw new Error('probe-after-commit')
    })
    await service().recoverInterruptedSessions()
    interrupt.mockRestore()
    const countAfterCommit = db.getRehearsalRecordingTakes(rid).length
    expect(countAfterCommit).toBe(1)
    const sessionSurvived = existsSync(capturePath)
    await service().recoverInterruptedSessions()
    const finalTakes = db.getRehearsalRecordingTakes(rid)
    expect(sessionSurvived).toBe(true)
    expect(finalTakes).toHaveLength(1)
    expect(finalTakes[0]!.id).toBe(id)
    expect(existsSync(capturePath)).toBe(false)
  } finally { db.close() }
}, 20000)
