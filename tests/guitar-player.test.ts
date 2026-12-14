import { describe, expect, it, vi } from 'vitest'
import { demo } from '../site/guitar/demo.js'
import { indexTrack } from '../site/guitar/music.js'
import { Player } from '../site/guitar/player.js'

const guitars = demo.tracks.map(indexTrack)

function createPlayer() {
  const player = new Player()
  player.load(guitars, [{ name: 'Bass', notes: [{ start: 0, end: 1 }] }])
  return player
}

describe('guitar audio player', () => {
  it('changes from guitar to bass and drums without duplicating GM voices or losing guitar settings', () => {
    const player = new Player()
    player.load(guitars, [{ name: 'Keys', notes: [] }, ...demo.backing])
    expect(player.visible).toHaveLength(4)
    player.setDistortion(.74)
    player.setEnsemble(true)
    player.seek(7.25)
    player.select(2)
    expect(player.track).toMatchObject({ kind:'bass', lastFret:20, tuning:[43,38,33,28] })
    expect(player.selected.guitar).toBe(false)
    player.select(3)
    expect(player.track.kind).toBe('drums')
    expect(player.track.notes.slice(0,2).map(n => n.symbol)).toEqual(['×','●'])
    expect(player.time).toBe(7.25)
    expect(player.activeParts).toHaveLength(5)
    player.select(0)
    expect(player.distortion).toBe(.74)
  })

  it('can start with a drum track without any guitar part', () => {
    const player = new Player()
    player.load([], [demo.backing[1]])
    expect(player.track.kind).toBe('drums')
    expect(player.activeParts).toHaveLength(1)
    expect(player.activeParts[0]!.track.notes).toBe(demo.backing[1].notes)
  })

  it('keeps distortion on each guitar through mix changes and resets it for a new score', () => {
    const player = createPlayer()
    player.setDistortion(.68)
    player.select(1)
    expect(player.distortion).toBe(0)
    player.setDistortion(.22)
    player.setEnsemble(true)
    player.select(0)
    expect(player.distortion).toBe(.68)
    expect(player.activeParts.map(part => part.distortion)).toEqual([.68, .22, undefined])
    player.setEnsemble(false)
    player.select(1)
    expect(player.distortion).toBe(.22)
    player.load(guitars)
    expect(player.guitars.map(part => part.distortion)).toEqual([0, 0])
    expect(player.activeParts).toEqual([player.guitars[0]])
  })

  it('changes visual focus without restarting the ensemble or losing the loop', () => {
    const player = createPlayer()
    player.setEnsemble(true)
    const loop = { first: 1, last: 2, start: 2.5, end: 7.5 }
    Object.assign(player, { playing: true, context: { state: 'running', currentTime: 14 }, origin: 10, loop })
    const restart = vi.spyOn(player, 'restart').mockImplementation(() => {})
    player.select(1)
    expect(restart).not.toHaveBeenCalled()
    expect(player.time).toBe(4)
    expect(player.track).toBe(guitars[1])
    expect(player.loop).toBe(loop)
    expect(player.origin).toBe(10)
  })

  it('retimes a held bend and replaces only future attacks when speed changes', () => {
    const player = createPlayer()
    const context = { state: 'running', currentTime: 10.5 }
    Object.assign(player, { playing: true, context, origin: 10 })
    const [bend, next] = player.track.notes
    if (!bend || !next) throw new Error('Missing demo notes')
    const held = { note: bend, when: 10, retime: vi.fn() }
    const future = { note: next, when: 10 + next.start, source: { stop: vi.fn() } }
    player.voices.add(held)
    player.voices.add(future)
    const sound = vi.spyOn(player, 'sound').mockImplementation(() => {})
    player.setSpeed(.8312)
    expect(player.time).toBe(.5)
    expect(held.retime).toHaveBeenCalledWith(10.5 + (bend.end - .5) / .8312)
    expect(player.voices.has(held)).toBe(true)
    expect(future.source.stop).toHaveBeenCalledWith(10.5)
    expect(sound).toHaveBeenCalledTimes(1)
    expect(sound).toHaveBeenCalledWith(player.selected, next, next.start)
    context.currentTime += .1
    player.tick()
    expect(player.time).toBeCloseTo(.5 + .1 * .8312)
  })

  it('joins held accompaniment at the playhead and skips past percussion hits', () => {
    const player = createPlayer()
    const bass = player.parts[2]!
    const drum = { start: .2, end: .6, percussion: true }
    const hit = { start: .5, end: .6, percussion: true }
    const drums = { track: { notes: [drum, hit] }, longest: .4 }
    player.seek(.5)
    const sound = vi.spyOn(player, 'sound').mockImplementation(() => {})
    player.startPart(bass)
    player.startPart(drums)
    expect(sound.mock.calls).toEqual([[bass, bass.track.notes[0], .5], [drums, hit, .5]])
  })
})
