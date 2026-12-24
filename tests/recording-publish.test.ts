import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AudioHostEvent, AudioHostStopResult } from '../src/main/audio-host.js'
import { BandBuddyDatabase } from '../src/main/database.js'
import { RecordingBacking } from '../src/main/recording-backing.js'
import { RecordingService } from '../src/main/recording.js'

// Use the application schema and transaction boundaries with Node's SQLite ABI.
vi.mock('better-sqlite3', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  return { default: class extends DatabaseSync {
    pragma(statement: string) { this.exec('PRAGMA ' + statement) }
    transaction(fn: (...args: unknown[]) => unknown) {
      const run = (...args: unknown[]) => {
        this.exec('BEGIN')
        try { const result = fn(...args); this.exec('COMMIT'); return result }
        catch (error) { this.exec('ROLLBACK'); throw error }
      }
      return Object.assign(run, { deferred: run, immediate: run, exclusive: run })
    }
  } }
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
})

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

const opened = { sampleRate: 48000, bufferFrames: 128, latencyMs: 6, splitDevices: true }
const result = { frames: 4800, outputFrames: 4800, sampleRate: 48000, channels: 1, durationMs: 100, xruns: 0 }
async function fixture(frames = result.frames) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  const root = await mkdtemp(path.join(tmpdir(), 'BandBuddy publication-'))
  const db = new BandBuddyDatabase({ databasePath: path.join(root, 'library.db'), backupRoot: root,
    defaultLibraryRoot: root, pythonRoot: root, modelRoot: root })
  const songId = db.createSong({ title: 'Recording', artist: '', sourceRelPath: null, sourceHash: null,
    sourceFormat: 'existing-stems', durationMs: 4000, sampleRate: 48000, channels: 2, artworkRelPath: null, status: 'ready' })
  db.activateSeparation(songId, 'test-job', 'test', 'cpu', [
    { type: 'vocals', relPath: 'backing.wav', peaksRelPath: null, durationMs: 4000, sampleRate: 48000, channels: 2 }
  ])
  const track = db.createRecordingTrack(songId)
  const request = { songId, recordingTrackId: track.id, positionMs: 0, practice: db.getSong(songId)!.practice }
  vi.spyOn(RecordingBacking, 'create').mockResolvedValue({
    frames: 192000, advance: vi.fn(), dispose: async () => {}, done: Promise.resolve()
  } as never)
  let emit!: (event: AudioHostEvent) => void
  const wav = Buffer.alloc(44 + frames * 4)
  wav.write('RIFF'); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(3, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24)
  wav.writeUInt16LE(32, 34); wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 8, 4); wav.writeUInt32LE(frames * 4, 40)
  const host = {
    onEvent: (listener: typeof emit) => { emit = listener },
    devicesForSession: async () => [{ id: 'device', backend: 'wasapi-shared', name: 'Mock',
      defaultInput: true, defaultOutput: true, inputChannels: 1, outputChannels: 2, sampleRates: [48000] }],
    start: vi.fn(async ({ capturePath }: { capturePath: string }) => { await writeFile(capturePath, wav); return opened }),
    stop: vi.fn(async (): Promise<AudioHostStopResult | null> => result), cancel: vi.fn(async () => null), shutdown: vi.fn()
  }
  const media = {
    probe: async () => ({ durationMs: 100, sampleRate: 48000, channels: 1 }),
    generatePeaks: vi.fn(async (_source: string, file: string) => {
      await writeFile(file, JSON.stringify({ version: 1, sampleRate: 48000, min: [-1], max: [1] }))
    })
  }
  const service = new RecordingService({ songDirectory: path.join, toLibraryRelative: path.relative, resolveLibraryPath: path.join } as never,
    db, media as never, host as never, { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never, vi.fn(), vi.fn(), vi.fn())
  cleanups.push(async () => {
    await service.shutdown()
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return { service, db, request, songId, track, root, host, media, wav, emit }
}

it('drains an opening capture once, even if stop races an outstanding start acknowledgement and a second stop', async () => {
  const { service, db, request, host, track, root, wav } = await fixture()
  const started = gate(), ack = gate()
  host.start.mockImplementationOnce(async ({ capturePath }) => {
    await writeFile(capturePath, wav)
    started.release()
    await ack.ready
    return opened
  })
  const opening = service.start(request)
  await started.ready
  const one = service.stop(), two = service.stop()
  ack.release()
  await opening
  const take = await one
  expect(await two).toEqual(take)
  expect(host.stop).toHaveBeenCalledOnce()
  expect(host.cancel).not.toHaveBeenCalled()
  expect(db.getRecordingTrack(track.id)?.activeTakeId).toBe(take!.id)
  expect(take!.deviceSnapshot.initialAlignmentOffsetMs).toBe(-6)
  expect(await readFile(path.join(root, db.getRecordingTakeFile(take!.id)!.sourceRelPath))).toEqual(wav)
})

it('persists a capture on application exit and rejects new recording requests during shutdown', async () => {
  const { service, host, db, request, songId, track, root, wav } = await fixture()
  await service.start(request)
  const ack = gate(), stopping = gate()
  host.stop.mockImplementationOnce(async () => { stopping.release(); await ack.ready; return result })
  const closing = service.shutdown(true)
  await stopping.ready
  expect(host.shutdown).not.toHaveBeenCalled()
  ack.release()
  await closing
  const takes = db.getRecordingTakes(songId)
  expect(takes).toHaveLength(1)
  expect(db.getRecordingTrack(track.id)?.activeTakeId).toBe(takes[0]!.id)
  expect(await readFile(path.join(root, db.getRecordingTakeFile(takes[0]!.id)!.sourceRelPath))).toEqual(wav)
  expect(host.shutdown).toHaveBeenCalledOnce()
  expect(host.cancel).not.toHaveBeenCalled()
  await expect(service.start(request)).rejects.toMatchObject({ name: 'AbortError' })
  expect(host.start).toHaveBeenCalledOnce()
})

it('publishes only once when automatic end and manual stop coincide, then keeps both takes on rerecord', async () => {
  const { service, host, db, request, songId, track, emit } = await fixture()
  await service.start(request)
  const ack = gate()
  host.stop.mockImplementationOnce(async () => { await ack.ready; return null })
  const stopping = service.stop()
  emit({ event: 'finished', data: result })
  emit({ event: 'crashed', data: { error: 'late host exit' } })
  ack.release()
  const first = await stopping
  expect(db.getRecordingTakes(songId)).toHaveLength(1)
  await service.start(request)
  const second = await service.stop()
  expect(second!.id).not.toBe(first!.id)
  expect(db.getRecordingTrack(track.id)?.activeTakeId).toBe(second!.id)
  expect(db.getRecordingTakes(songId)).toHaveLength(2)
})

it('still honors explicit discard while the capture is opening', async () => {
  const { service, host, db, request, songId } = await fixture()
  const started = gate(), ack = gate()
  host.start.mockImplementationOnce(async () => {
    started.release()
    await ack.ready
    return opened
  })
  const opening = service.start(request)
  await started.ready
  const discard = service.cancel()
  ack.release()
  await expect(opening).rejects.toThrow('RECORDING_CANCELLED')
  await discard
  expect(host.cancel).toHaveBeenCalledOnce()
  expect(host.stop).not.toHaveBeenCalled()
  expect(service.getState().phase).toBe('idle')
  expect(db.getRecordingTakes(songId)).toEqual([])
})

it('rolls back the row and track selection on a readback error and retries the retained file exactly once', async () => {
  const { service, db, request, track, songId, host, wav } = await fixture()
  await service.start(request)
  const previous = await service.stop()
  await vi.waitFor(() => expect(db.getRecordingTake(previous!.id)?.peaksUrl).toBeTruthy())
  await service.start(request)
  vi.spyOn(db, 'getRecordingTake').mockImplementationOnce(() => { throw new Error('readback failed') })
  await expect(service.stop()).rejects.toThrow('readback failed')
  expect(db.getRecordingTrack(track.id)?.activeTakeId).toBe(previous!.id)
  expect(db.getRecordingTakes(songId)).toHaveLength(1)
  expect(await readFile(host.start.mock.calls[1]![0].capturePath)).toEqual(wav)
  await service.ensureSongRecovered(songId)
  await service.ensureSongRecovered(songId)
  expect(db.getRecordingTakes(songId)).toHaveLength(2)
  expect(db.getRecordingTake(db.getRecordingTrack(track.id)!.activeTakeId!)?.interrupted).toBe(true)
})

it('recovers a nonempty WAV despite an incorrect zero-frame acknowledgement', async () => {
  const { service, host, request } = await fixture()
  await service.start(request)
  host.stop.mockResolvedValueOnce({ ...result, frames: 0 })
  await expect(service.stop()).resolves.toMatchObject({ durationMs: 100, interrupted: true })
})

it('restores a WAV rolled back after a legacy database commit without making a duplicate take', async () => {
  const { service, host, db, request, songId, root, wav } = await fixture()
  await service.start(request)
  const capture = host.start.mock.calls[0]![0].capturePath
  const session = path.dirname(capture)
  const journal = await readFile(path.join(session, 'session.json'))
  const take = (await service.stop())!
  const source = path.join(root, db.getRecordingTakeFile(take.id)!.sourceRelPath)
  await vi.waitFor(() => expect(existsSync(session)).toBe(false))
  await mkdir(session)
  await writeFile(path.join(session, 'session.json'), journal)
  await writeFile(path.join(session, 'publish.json'), JSON.stringify({ takeId: take.id, result }))
  await rename(source, capture)
  await service.ensureSongRecovered(songId)
  expect(await readFile(source)).toEqual(wav)
  expect(existsSync(session)).toBe(false)
  expect(db.getRecordingTakes(songId).map(row => row.id)).toEqual([take.id])
})

it.each([0, 4800])('distinguishes a stopped count-in from missing input after %d transport frames', async outputFrames => {
  const { service, host, db, request, songId } = await fixture(0)
  await service.start(request)
  host.stop.mockResolvedValueOnce({ ...result, frames: 0, outputFrames, durationMs: 0 })
  if (outputFrames) await expect(service.stop()).rejects.toThrow('未收到输入')
  else await expect(service.stop()).resolves.toBeNull()
  expect(db.getRecordingTakes(songId)).toEqual([])
  expect(service.isActive()).toBe(false)
})

it('invalidates old peaks on alignment change without losing the original offset or audio', async () => {
  const { service, db, request, media } = await fixture()
  const segment = { id: 'verse', name: 'Verse', startMs: 200, endMs: 900, stem: 'vocals' as const }
  Object.assign(request.practice, { loopEnabled: true, loopStartMs: 200, loopEndMs: 900, selectedSegmentId: segment.id,
    segments: [segment] })
  await service.start(request)
  const take = (await service.stop())!
  await vi.waitFor(() => expect(db.getRecordingTake(take.id)?.peaksUrl).toBeTruthy())
  media.generatePeaks.mockRejectedValueOnce(new Error('waveform failed'))
  const changed = await service.updateTake({ takeId: take.id, alignmentOffsetMs: 12 })
  expect(changed).toMatchObject({ peaksUrl: null, alignmentOffsetMs: 12, deviceSnapshot: { initialAlignmentOffsetMs: -6, segment } })
  expect(changed.sourceMediaUrl).toBe(take.sourceMediaUrl)
})
