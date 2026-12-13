import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { activeLoopRange } from '@shared/playback.js'
import { practiceMix } from '@shared/practice-mix.js'
import { LoopTrainer, nearestBeat, restoreSegment } from '@shared/practice-training.js'
import { practiceStateSchema } from '@shared/ipc.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { pedalEvent } from '../src/renderer/src/components/use-pedal.js'
import { trimPlaybackCache } from '../src/main/playback-cache.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const song = fixtureDetail(fixtureSongs[0]!)
const practice = { ...song.practice, selectedStem: 'bass' as const, loopStartMs: 100, loopEndMs: 7100, loopEnabled: true,
  playbackRate: .7, trainer: { repeats: 3, step: 5, target: .78 } }

describe('practice tools', () => {
  it('persists a section and restores range, tempo and target without retouching manual gains', () => {
    const s = { id: 'a1cd024e-6838-4814-9234-74e3bfd7aee8', name: '桥段', note: '听鼓', stem: 'bass' as const, listen: 'guide' as const,
      startMs: 100, endMs: 7100, playbackRate: .7, pitchSemitones: -2, guitarSplitEnabled: false, vocalSplitEnabled: false }
    const value = practiceStateSchema.parse({ ...practice, segments: [s], selectedSegmentId: s.id })
    const patch = restoreSegment(song, value.segments![0]!)
    expect(patch).toMatchObject({ loopStartMs: 100, loopEndMs: 7100, positionMs: 100, pitchSemitones: -2, playbackRate: .7, selectedStem: 'bass', listen: 'guide' })
    expect(patch).not.toHaveProperty('tracks')
    expect(restoreSegment({ ...song, stems: [] }, s).listen).toBe('mix')
    expect(practiceStateSchema.safeParse({ ...practice, segments: [{ ...s, endMs: 99 }] }).success).toBe(false)
  })
  it('isolates listening modes and restores the original mix', () => {
    const p = { ...practice, tracks: practice.tracks.map(t => ({ ...t, muted: false, solo: false })) }
    const original = practiceMix(song, p).gains
    const guide = practiceMix(song, { ...p, listen: 'guide' }).gains
    expect(guide.get('bass')).toBeCloseTo(original.get('bass')! * 10 ** (-9/20))
    expect(practiceMix(song, { ...p, listen: 'solo' }).gains.get('drums')).toBe(0)
    expect(practiceMix(song, { ...p, listen: 'backing' }).gains.get('bass')).toBe(0)
    expect(practiceMix(song, { ...p, listen: 'mix' }).gains).toEqual(original)
  })
  it('counts only complete loops, skips a seek and a recording, and stops at the target', () => {
    const t = new LoopTrainer()
    t.start(practice, 100)
    expect(t.wrap(practice, false)).toBeNull()
    t.start(practice, 6900)
    expect(t.wrap(practice, false)).toBeNull()
    expect(t.wrap(practice, true)).toBeNull()
    t.start(practice, 100)
    const p = { ...practice }
    const rates = []
    for (let n = 0; n < 15; n++) {
      const next = t.wrap(p, false)
      if (next !== null) { p.playbackRate = next; rates.push([n+1, next]) }
    }
    expect(rates).toEqual([[3, .75], [6, .78]])
    expect(activeLoopRange(p)).toEqual({ startMs: 100, endMs: 7100 })
  })
  it('snaps to measured beats and respects a manual tempo edit', () => {
    const p = { ...practice, metronomeBpm: 120, metronomeOffsetMs: 0 }
    const grid = { bpm: 120, beatOffsetMs: 0, confidence: .9, beatsMs: [0, 521, 1033, 1499, 2050], downbeatsMs: [0, 2050] }
    expect(nearestBeat(1340, p, grid)).toBe(1499)
    expect(nearestBeat(1340, p, grid, true)).toBe(2050)
    expect(nearestBeat(1340, { ...p, metronomeBpm: 100 }, grid)).toBe(1200)
  })
  it('maps note off and zero velocity to a release and separates controllers by device', () => {
    const key = pedalEvent('a', Uint8Array.of(144, 62, 110))!.key
    for (const op of [128, 144]) expect(pedalEvent('a', Uint8Array.of(op,62,0))).toMatchObject({ key, down: false })
    expect(pedalEvent('a', Uint8Array.of(176,62,64))).toMatchObject({ down: true })
    expect(pedalEvent('b', Uint8Array.of(144,62,100))!.key).not.toBe(key)
    expect(pedalEvent('b', Uint8Array.of(248))).toBeNull()
  })
  it('evicts old renders first, preserving active, temporary and unrelated audio', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bb-cache-'))
    roots.push(root)
    const [old, recent, pinned, temp, other] = ['a','b','c'].map(x => x.repeat(64) + '.wav').concat(['a'.repeat(64) + '-tmp.wav', 'music.wav'])
    for (const file of [old, recent, pinned, temp, other]) await writeFile(path.join(root, file!), '1234')
    await utimes(path.join(root, old!), 1, 1)
    const keep = new Set([path.join(root, pinned!)])
    expect(await trimPlaybackCache(root, keep, 8)).toBe(8)
    expect(await readdir(root)).not.toContain(old)
    expect(await trimPlaybackCache(root, keep, 0)).toBe(4)
    expect((await readdir(root)).sort()).toEqual([pinned, temp, other].sort())
  })
})
