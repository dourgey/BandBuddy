import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { RecordingService } from '../src/main/recording.js'
import { saveRecordingJournal } from '../src/main/recording-recovery.js'

vi.mock('electron', () => ({}))
const pause = vi.hoisted(() => vi.fn((_ms: number) => new Promise<void>(resolve => setImmediate(resolve))))
vi.mock('node:timers/promises', () => ({ setTimeout: pause }))

function barrier() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const next of cleanups.splice(0)) await next()
  pause.mockReset()
})

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'bb-recording-recovery-'))
  const song = { id: randomUUID(), title: '练习曲', durationMs: 5000 }
  const track = { id: randomUUID(), songId: song.id }
  const id = randomUUID(), session = path.join(root, song.id, '.recording-sessions', id)
  const captured = path.join(session, 'capture.part.wav')
  await mkdir(session, { recursive: true })
  const wav = Buffer.alloc(44 + 4800 * 4)
  wav.write('RIFF'); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(3, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24)
  wav.writeUInt16LE(32, 34); wav.write('data', 36); wav.writeFloatLE(.5, 44)
  await writeFile(captured, wav)
  const staleSource = path.join(root, '原曲库.wav')
  await writeFile(staleSource, wav)
  await saveRecordingJournal(session, 'session.json', {
    id, version: 3, songId: song.id, recordingTrackId: track.id, startPositionMs: 0, endPositionMs: 5000,
    playbackRate: 1, capturePath: staleSource,
    device: { settings: { inputChannels: [0] }, sampleRate: 48000, input: {}, output: {}, deviceAlignmentOffsetMs: 0 }
  })
  const all = vi.fn((cursor: string) => cursor ? [] : [{ song_id: 'no-sessions' }, { song_id: song.id }])
  const db = {
    sqlite: { prepare: vi.fn(() => ({ all })) },
    getSettings: () => ({ libraryRoot: root }),
    getSong: () => song, listPlaybackSongs: vi.fn(() => [song]),
    getRecordingTrack: () => track, getRecordingTakes: () => [],
    getRecordingTake: vi.fn((_id: string) => null as { songId: string } | null),
    createRecordingTake: vi.fn((take: { id: string }) => take), nextRecordingTakeName: () => '第一遍'
  }
  const media = {
    probe: vi.fn(async () => ({ durationMs: 100, channels: 1, sampleRate: 48000 })),
    generatePeaks: vi.fn(async () => { throw new Error('defer waveform') })
  }
  const report = vi.fn(), state = vi.fn(), changed = vi.fn()
  const service = new RecordingService({ songDirectory: path.join, toLibraryRelative: path.relative } as never,
    db as never, media as never, { onEvent: vi.fn(), shutdown: vi.fn() } as never,
    { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never, state, vi.fn(), changed, report)
  cleanups.push(async () => {
    await service.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return { root, song, session, captured, staleSource, service, db, all, media, report, state, changed }
}

it('delays discovery, yields to live audio and shares publication with a simultaneous song open', async () => {
  const { song, service, db, all, media, report, state, changed, staleSource } = await setup()
  const painted = barrier(), start = barrier(), probe = barrier(), finish = barrier()
  pause.mockImplementationOnce(() => painted.wait).mockImplementationOnce(() => start.wait)
  media.probe.mockImplementationOnce(async () => {
    probe.release()
    await finish.wait
    return { durationMs: 100, channels: 1, sampleRate: 48000 }
  })
  let busy = true
  service.startBackgroundRecovery(() => busy)
  expect(pause).toHaveBeenCalledWith(4000, undefined, expect.anything())
  expect(db.sqlite.prepare).not.toHaveBeenCalled()
  painted.release()
  await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(2))
  expect(all).not.toHaveBeenCalled()
  busy = false
  start.release()
  await probe.wait
  const opened = service.ensureSongRecovered(song.id)
  finish.release()
  await opened
  await vi.waitFor(() => expect(all).toHaveBeenCalledWith(song.id))
  expect(db.sqlite.prepare).toHaveBeenCalledWith(expect.stringMatching(/FROM recording_tracks[\s\S]*LIMIT 32/))
  expect(db.listPlaybackSongs.mock.calls).toEqual([[song.id]])
  expect(db.createRecordingTake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ songId: song.id, interrupted: true }))
  expect((await readFile(staleSource)).readUInt32LE(4)).toBe(0)
  expect(report).toHaveBeenCalledExactlyOnceWith(song.title, 1, 0)
  expect(changed).toHaveBeenCalledOnce()
  expect(state).not.toHaveBeenCalled()
})

it('retains a capture on failed probe or failed publication and retries without changing live audio state', async () => {
  const { song, service, db, media, report, state, captured, session } = await setup()
  media.probe.mockResolvedValueOnce({ durationMs: 0, channels: 1, sampleRate: 48000 })
  await service.ensureSongRecovered(song.id)
  expect(report).toHaveBeenLastCalledWith(song.title, 0, 1)
  expect((await readFile(captured)).readFloatLE(44)).toBe(.5)
  expect(db.createRecordingTake).not.toHaveBeenCalled()
  db.createRecordingTake.mockImplementationOnce(() => { throw new Error('SQLITE_FULL') })
  await service.ensureSongRecovered(song.id)
  expect((await readFile(captured)).readFloatLE(44)).toBe(.5)
  const publication = JSON.parse(await readFile(path.join(session, 'publish.json'), 'utf8'))
  await service.ensureSongRecovered(song.id)
  expect(db.createRecordingTake).toHaveBeenLastCalledWith(expect.objectContaining({ id: publication.takeId }))
  expect(report).toHaveBeenLastCalledWith(song.title, 1, 0)
  expect(state).not.toHaveBeenCalled()
})

it('does not discard a remaining capture on conflicting committed metadata', async () => {
  const { song, service, db, report, root, session, captured } = await setup()
  const takeId = randomUUID(), folder = path.join(root, song.id, 'recordings', takeId)
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, 'source.wav'), 'other audio')
  await saveRecordingJournal(session, 'publish.json', { takeId, result: {} })
  db.getRecordingTake.mockReturnValue({ songId: song.id })
  await service.ensureSongRecovered(song.id)
  expect(db.createRecordingTake).not.toHaveBeenCalled()
  expect((await readFile(captured)).readFloatLE(44)).toBe(.5)
  expect(await readFile(path.join(folder, 'source.wav'), 'utf8')).toBe('other audio')
  expect(report).toHaveBeenCalledWith(song.title, 0, 1)
})

it('blocks recovery during storage migration and resumes even if migration failed', async () => {
  const { song, service, db } = await setup()
  await expect(service.withRecoveryPaused(async () => {
    await service.ensureSongRecovered(song.id)
    throw new Error('migration failed')
  })).rejects.toThrow('migration failed')
  expect(db.listPlaybackSongs).not.toHaveBeenCalled()
  await service.ensureSongRecovered(song.id)
  expect(db.createRecordingTake).toHaveBeenCalledOnce()
})

it('drains pending publication and recovery waveform writes before deleting a song', async () => {
  const { song, service, media, db } = await setup()
  const reading = barrier(), finishProbe = barrier(), waveform = barrier(), finishWaveform = barrier()
  media.probe.mockImplementationOnce(async () => {
    reading.release()
    await finishProbe.wait
    return { durationMs: 100, channels: 1, sampleRate: 48000 }
  })
  media.generatePeaks.mockImplementationOnce(async () => {
    waveform.release()
    await finishWaveform.wait
    throw new Error('defer waveform')
  })
  const remove = vi.fn(async () => {})
  const recovery = service.ensureSongRecovered(song.id)
  await reading.wait
  const deletion = service.withRecoveryPaused(remove, song.id)
  try {
    finishProbe.release()
    await waveform.wait
    await recovery
    expect(db.createRecordingTake).toHaveBeenCalledOnce()
    expect(remove).not.toHaveBeenCalled()
  } finally { finishWaveform.release() }
  await deletion
  expect(remove).toHaveBeenCalledOnce()
})
