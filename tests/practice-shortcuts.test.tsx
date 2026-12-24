// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent } from '@testing-library/react'
import { practiceStateSchema } from '@shared/ipc.js'
import { practiceMix } from '@shared/practice-mix.js'
import type { PracticeState, SongDetail } from '@shared/domain.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { shortcutMix, availableVoices } from '../src/renderer/src/practice-shortcuts.js'
import { readTime } from '../src/renderer/src/components/LoopLibrary.js'
import { PracticeTools } from '../src/renderer/src/components/PracticeTools.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'
import { RehearsalStage } from '../src/renderer/src/pages/RehearsalStage.js'
import { buildRehearsalTimeline, rehearsalTimelinePosition } from '@shared/rehearsal.js'
import { fixtureRehearsal } from '../src/renderer/src/fixtures.js'

afterEach(() => { cleanup(); usePlayerStore.getState().unload() })
const songFixture = () => fixtureDetail(fixtureSongs[0]!)
const button = (name: string) => screen.getByRole('button', { name })

describe('practice listening shortcuts', () => {
  it('preserves muted takes across comparisons and ignores a take from another track', () => {
    const song = songFixture()
    song.recordingTracks = [
      { id: 'live', activeTakeId: 'take', muted: true, solo: false, gainDb: -4 },
      { id: 'wrong', activeTakeId: 'take', muted: false, solo: false, gainDb: -4 }
    ] as SongDetail['recordingTracks']
    song.recordingTakes = [{ id: 'take', recordingTrackId: 'live' }] as SongDetail['recordingTakes']
    const preview = shortcutMix(song, song.practice, 'vocals', 'recording')!
    expect(preview.recordings.map(change => change.id)).toEqual(['live'])
    Object.assign(song.recordingTracks[0]!, preview.recordings[0]!.patch)
    const next = shortcutMix(song, { ...song.practice, ...preview.practice }, 'vocals', 'backing')!
    expect(next.recordings).toEqual([{ id: 'live', patch: { muted: true, solo: false, gainDb: -4 } }])
  })

  it('restores the mix when clicking the highlighted shortcut again', () => {
    const song = songFixture()
    usePlayerStore.getState().loadSong(song)
    function Toolbar() {
      const state = usePlayerStore()
      return <PracticeTools song={song} practice={state.practice!} selectedStem="vocals" locked={false}
        onSelected={vi.fn()} onPatch={state.patchPractice} onRecordingTrack={vi.fn()} onRestart={vi.fn()} />
    }
    render(<Toolbar />)
    for (const label of ['去掉跟练', '只听']) {
      const start = usePlayerStore.getState().practice!.tracks
      fireEvent.click(button(label))
      expect(button(label).getAttribute('aria-pressed')).toBe('true')
      fireEvent.click(button(label))
      expect(button(label).getAttribute('aria-pressed')).toBe('false')
      expect(usePlayerStore.getState().practice!.tracks).toEqual(start)
    }
  })

  it('compares original, backing, a voice and the recording, keeping a single reversible mix', () => {
    const song = songFixture()
    const guitar = song.practice.tracks.find(t => t.stemType === 'guitar')!
    Object.assign(guitar, { gainDb: -60, outputChannelPair: 3, name: '老琴' })
    song.recordingTracks = [{ id: 'rec', activeTakeId: 'take', muted: false, solo: true, gainDb: -4 }] as SongDetail['recordingTracks']
    song.recordingTakes = [{ id: 'take', recordingTrackId: 'rec' }] as SongDetail['recordingTakes']
    const apply = (action: Parameters<typeof shortcutMix>[3]) => {
      const next = shortcutMix(song, song.practice, 'guitar', action)!
      song.practice = practiceStateSchema.parse({ ...song.practice, ...next.practice })
      for (const change of next.recordings) Object.assign(song.recordingTracks.find(t => t.id === change.id)!, change.patch)
      return [...practiceMix(song, song.practice).gains].filter(([, value]) => value > 0).map(([id]) => id)
    }
    expect(apply('listen')).toEqual(['guitar'])
    expect(apply('backing')).not.toContain('guitar')
    expect(apply('source')).toEqual(['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'])
    expect(apply('recording')).toEqual(['rec'])
    song.practice.tracks.find(t => t.stemType === 'guitar')!.name = '新名称'
    expect(apply('undo')).toEqual(['rec'])
    expect(song.practice.tracks.find(t => t.stemType === 'guitar')).toMatchObject({ gainDb: -60, name: '新名称', outputChannelPair: 3 })
    expect(song.recordingTracks[0]).toMatchObject({ gainDb: -4, solo: true })
    expect(song.practice.mixBeforeShortcut).toBeUndefined()
  })
  it('preserves hidden alternatives and refuses a missing target or an empty backing', () => {
    const song = songFixture()
    expect(availableVoices(song, song.practice)).toHaveLength(6)
    const hidden = song.practice.tracks.find(t => t.stemType === 'lead_guitar')!
    hidden.solo = true
    const changes = shortcutMix(song, song.practice, 'guitar', 'listen')!
    expect(changes.practice.tracks.find(t => t.stemType === 'lead_guitar')).toBe(hidden)
    expect(shortcutMix(song, song.practice, 'lead_guitar', 'listen')).toBeNull()
    expect(shortcutMix(song, song.practice, 'guitar', 'recording')).toBeNull()
    song.sourceFormat = 'existing-stems'
    song.stems = song.stems.filter(s => s.type === 'lead_guitar')
    expect(shortcutMix(song, song.practice, 'lead_guitar', 'backing')).toBeNull()
  })
})

describe('saved practice sections', () => {
  it('parses minutes, seconds and milliseconds and rejects malformed times', () => {
    expect(readTime('1:02.05')).toBe(62050)
    expect(readTime('62,05')).toBe(62050)
    for (const invalid of ['0:61', '2:-1', '1:2:3', '', '1.0001']) expect(readTime(invalid)).toBeNaN()
  })
  it('retains section bounds and tempo across switching, validates IPC, starts at A and confirms deletion', async () => {
    const song = songFixture()
    usePlayerStore.getState().loadSong(song)
    const restart = vi.fn()
    function Panel() {
      const state = usePlayerStore()
      return <PracticeTools song={song} practice={state.practice!} selectedStem="vocals" locked={false}
        onSelected={vi.fn()} onPatch={state.patchPractice} onRecordingTrack={vi.fn()} onRestart={restart} />
    }
    const { unmount } = render(<Panel />)
    fireEvent.click(button('练习片段'))
    const name = await screen.findByLabelText('片段名称')
    fireEvent.change(name, { target: { value: '副歌' } })
    fireEvent.change(screen.getByLabelText('开始'), { target: { value: '1:20.1' } })
    expect((button('保存片段') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('结束'), { target: { value: '1:40' } })
    fireEvent.click(button('慢练 0.75×'))
    fireEvent.click(button('保存片段'))
    const saved: PracticeState = practiceStateSchema.parse(usePlayerStore.getState().practice)
    expect(saved.playbackRate).toBe(1)
    expect(saved.savedLoops?.[0]).toMatchObject({ name: '副歌', startMs: 80100, endMs: 100000, playbackRate: 0.75 })
    unmount()
    usePlayerStore.getState().loadSong(fixtureDetail(fixtureSongs[1]!))
    expect(usePlayerStore.getState().practice?.savedLoops).toBeUndefined()
    usePlayerStore.getState().loadSong({ ...song, practice: saved })
    render(<Panel />)
    fireEvent.click(button('练习片段 · 1'))
    fireEvent.click(await screen.findByRole('button', { name: '播放片段 副歌' }))
    expect(restart).toHaveBeenCalledOnce()
    expect(usePlayerStore.getState().practice).toMatchObject({ loopEnabled: true, loopStartMs: 80100, loopEndMs: 100000, playbackRate: .75 })
    fireEvent.click(button('练习片段 · 1'))
    fireEvent.click(button('删除片段 副歌'))
    expect(usePlayerStore.getState().practice!.savedLoops).toHaveLength(1)
    fireEvent.click(button('确认删除'))
    expect(usePlayerStore.getState().practice!.savedLoops).toHaveLength(0)
  })
})

it('distinguishes countdowns and transitions from the next actual song', () => {
  const first = songFixture()
  first.practice.countInBeats = 4
  const timeline = buildRehearsalTimeline(fixtureRehearsal.items, [first, fixtureDetail(fixtureSongs[1]!)])
  const stage = (ms: number) => <RehearsalStage timeline={timeline} name="演出" position={rehearsalTimelinePosition(timeline, ms)}
    playing={true} recording={false} paused={false} onExit={vi.fn()} />
  const { rerender } = render(stage(0))
  expect(screen.getByText('预备拍')).toBeDefined()
  expect(screen.getByText('Hotel California')).toBeDefined()
  rerender(stage(timeline.segments.find(s => s.kind === 'transition')!.startMs))
  expect(screen.getByText('衔接倒计时')).toBeDefined()
  expect(screen.getByText('Hotel California')).toBeDefined()
  rerender(stage(timeline.totalDurationMs - 100))
  expect(screen.getByText('没有后续曲目')).toBeDefined()
})
