// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { PracticeRoom } from '../src/renderer/src/pages/PracticeRoom.js'
import { createDefaultRecordingTrackState, type RecordingTake } from '../packages/shared/src/domain.js'
import { patchTrackStates, usePlayerStore } from '../src/renderer/src/player-store.js'

vi.mock('../src/renderer/src/components/Waveform.js', () => ({
  Waveform: ({ peaksUrl }: { peaksUrl: string | null }) => <div className="waveform" data-peaks={peaksUrl} />
}))
vi.mock('../src/renderer/src/arsenal/RecordingEffects.js', () => ({ RecordingEffects: ({ controls }: { controls: React.ReactNode }) => <span className="ms-buttons">{controls}</span> }))

afterEach(() => { cleanup(); usePlayerStore.getState().unload() })

function practiceRoomProps(song = fixtureDetail(fixtureSongs[0]!)): ComponentProps<typeof PracticeRoom> {
  return {
    song,
    practice: song.practice,
    currentMs: 0,
    playing: false,
    selectedStem: 'vocals',
    availableOutputChannelPairs: 6,
    recordingState: {
      target: 'song', phase: 'idle', sessionId: null, songId: null, recordingTrackId: null,
      sourcePositionMs: 0, countInRemaining: 0, sampleRate: 0, bufferFrames: 0,
      latencyMs: 0, xruns: 0, splitDevices: false, message: '', error: null
    },
    recordingMeter: { peak: [0, 0], rms: [0, 0], clipped: false, sourcePositionMs: 0, recording: false },
    locked: false,
    onBack: () => undefined,
    onSeek: () => undefined,
    onTogglePlayback: () => undefined,
    onRestart: () => undefined,
    onCycleLoop: () => undefined,
    onPatch: () => undefined,
    onGuitarSplit: () => undefined,
    onVocalSplit: () => undefined,
    onTrack: () => undefined,
    onSelected: () => undefined,
    onExport: () => undefined,
    onAddRecordingTrack: () => undefined,
    onEdit: () => undefined,
    onMore: () => undefined,
    onRecord: () => undefined,
    onStopRecording: () => undefined,
    onCancelRecording: () => undefined,
    onSelectTake: () => undefined,
    onUpdateTake: () => undefined,
    onDeleteTake: () => undefined,
    onRecordingTrack: () => undefined,
    onUseTakePractice: () => undefined
  }
}

describe('PracticeRoom output routing', () => {
  it('automatically commits stem and recording names on Enter or blur and cancels with Escape', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    song.recordingTracks = [{ ...createDefaultRecordingTrackState(song.id, 'recording-name'), name: '录音轨' }]
    const onTrack = vi.fn(), onRecordingTrack = vi.fn()
    render(<PracticeRoom {...practiceRoomProps(song)} onTrack={onTrack} onRecordingTrack={onRecordingTrack} />)
    fireEvent.doubleClick(document.querySelector('[data-track-order-key="stem:vocals"] .track-identity b')!)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '自定义人声' } }); fireEvent.blur(input)
    expect(onTrack).toHaveBeenCalledWith('vocals', { name: '自定义人声' })
    fireEvent.doubleClick(screen.getByText('录音轨', { exact: true }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '我的吉他' } })
    fireEvent.blur(screen.getByRole('textbox'))
    expect(onRecordingTrack).toHaveBeenCalledWith('recording-name', { name: '我的吉他' })
    fireEvent.doubleClick(screen.getByText('录音轨', { exact: true }))
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    expect(onRecordingTrack).toHaveBeenCalledTimes(1)
  })
  it('toggles full vocals and the lead/backing pair with one button while retaining both mixes', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const full = song.practice.tracks.find(track => track.stemType === 'vocals')!
    const backing = song.practice.tracks.find(track => track.stemType === 'backing_vocals')!
    Object.assign(full, { gainDb: -7, solo: true, outputChannelPair: 3 })
    Object.assign(backing, { gainDb: -4, muted: true, outputChannelPair: 5 })
    usePlayerStore.getState().loadSong(song)
    const toggle = vi.fn((enabled: boolean) => usePlayerStore.getState().patchPractice({ vocalSplitEnabled: enabled }))
    function Room() {
      const practice = usePlayerStore(state => state.practice)!
      const selectedStem = usePlayerStore(state => state.selectedStem)
      return <PracticeRoom {...practiceRoomProps(song)} practice={practice} selectedStem={selectedStem} onVocalSplit={toggle} />
    }
    render(<Room />)
    const button = screen.getByRole('button', { name: '人声分轨' })
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('combobox', { name: '人声输出通道' })).toBeTruthy()
    fireEvent.click(button)
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('combobox', { name: '人声输出通道' })).toBeNull()
    expect(screen.getByRole('combobox', { name: '主唱输出通道' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '和声输出通道' })).toBeTruthy()
    expect(usePlayerStore.getState().selectedStem).toBe('lead_vocals')
    fireEvent.click(button)
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('combobox', { name: '人声输出通道' })).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: '主唱输出通道' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: '和声输出通道' })).toBeNull()
    expect(usePlayerStore.getState().selectedStem).toBe('vocals')
    expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'vocals')).toEqual(full)
    expect(usePlayerStore.getState().practice!.tracks.find(track => track.stemType === 'backing_vocals')).toEqual(backing)
    expect(toggle.mock.calls).toEqual([[true], [false]])
  })
  it('requests vocal mode from the header and disables it during processing, recording or imported stems', () => {
    const song = fixtureDetail(fixtureSongs[0]!), toggle = vi.fn()
    song.vocalSplitStatus = 'missing'
    const { rerender } = render(<PracticeRoom {...practiceRoomProps(song)} onVocalSplit={toggle} />)
    fireEvent.click(screen.getByRole('button', { name: '人声分轨' }))
    expect(toggle).toHaveBeenCalledExactlyOnceWith(true)
    song.vocalSplitStatus = 'pending'
    rerender(<PracticeRoom {...practiceRoomProps(song)} onVocalSplit={toggle} vocalSplitStatus="正在下载并校验人声细分模型" />)
    expect(screen.getByRole('tooltip').textContent).toBe('正在下载并校验人声细分模型')
    const pending = screen.getByRole('button', { name: '人声分轨' })
    expect(pending.hasAttribute('disabled')).toBe(true)
    expect(pending.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id)
    fireEvent.click(pending)
    song.vocalSplitStatus = 'failed'
    rerender(<PracticeRoom {...practiceRoomProps(song)} onVocalSplit={toggle} />)
    expect(screen.getByRole('button', { name: '人声分轨' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('button', { name: '人声分轨' }).title).toBe('重试主唱与和声分离')
    rerender(<PracticeRoom {...practiceRoomProps(song)} locked onVocalSplit={toggle} />)
    const locked = screen.getByRole('button', { name: '人声分轨' })
    expect(locked.hasAttribute('disabled')).toBe(true)
    fireEvent.click(locked)
    song.sourceFormat = 'existing-stems'
    rerender(<PracticeRoom {...practiceRoomProps(song)} onVocalSplit={toggle} />)
    const imported = screen.getByRole('button', { name: '人声分轨' })
    expect(imported.hasAttribute('disabled')).toBe(true)
    fireEvent.click(imported)
    expect(toggle).toHaveBeenCalledOnce()
  })
  it('saves, recalls and removes a named interval without rewriting mixer tracks', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const props = practiceRoomProps(song)
    const onPatch = vi.fn(), onSeek = vi.fn()
    const practice = { ...song.practice, playbackRate: .7, loopStartMs: 1200, loopEndMs: 3600, loopEnabled: true }
    const { rerender } = render(<PracticeRoom {...props} onPatch={onPatch} practice={practice} onSeek={onSeek} />)
    fireEvent.click(screen.getByRole('button', { name: '片段练习' }))
    fireEvent.change(screen.getByLabelText('片段名称'), { target: { value: '间奏' } })
    fireEvent.click(screen.getByRole('button', { name: '存为新片段' }))
    const change = onPatch.mock.lastCall![0]
    expect(change.segments[0]).toMatchObject({ name: '间奏', startMs: 1200, endMs: 3600, playbackRate: .7 })
    rerender(<PracticeRoom {...props} onPatch={onPatch} practice={{ ...practice, ...change }} onSeek={onSeek} />)
    fireEvent.click(screen.getByRole('button', { name: /间奏 · .*70%/ }))
    expect(onSeek).toHaveBeenLastCalledWith(1200)
    expect(onPatch.mock.lastCall![0]).not.toHaveProperty('tracks')
    fireEvent.click(screen.getByRole('button', { name: '跟练 −9 dB' }))
    expect(onPatch.mock.lastCall![0]).toMatchObject({ listen: 'guide' })
    fireEvent.click(screen.getByRole('button', { name: '移除片段 间奏' }))
    expect(onPatch.mock.lastCall![0]).toEqual({ segments: [], selectedSegmentId: null })
  })

  it('keeps vocal actions available for a prepared vocal split', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    song.vocalSplitStatus = 'ready'; song.practice.vocalSplitEnabled = true
    const onVocalAction = vi.fn()
    render(<PracticeRoom {...practiceRoomProps(song)} onVocalAction={onVocalAction} />)
    const menus = screen.getAllByLabelText('人声选项')
    expect(menus).toHaveLength(2)
    for (const [index, [name, action]] of [['去主唱，保留和声', 'removeLead'], ['仅听和声', 'soloBacking']].entries()) {
      const menu = menus[index]!.closest('details')!
      fireEvent.click(menu.querySelector('summary')!)
      fireEvent.click(within(menu).getByRole('menuitem', { name }))
      expect(onVocalAction).toHaveBeenLastCalledWith(action)
      expect(menu.open).toBe(false)
    }
  })

  it('offers every detected stereo pair and persists a per-track selection', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const onTrack = vi.fn()
    render(<PracticeRoom
      {...practiceRoomProps(song)}
      onTrack={onTrack}
    />)

    const vocalsOutput = screen.getByRole('combobox', { name: '人声输出通道' })
    expect(vocalsOutput.textContent).toContain('1–2')
    expect(screen.getByText('多通道输出已启用 · 节拍器与录音预听固定到 1–2')).toBeTruthy()

    fireEvent.click(vocalsOutput)
    expect(screen.getAllByRole('option').map((option) => option.textContent))
      .toEqual(['1–2', '3–4', '5–6', '7–8', '9–10', '11–12'])

    fireEvent.click(screen.getByRole('option', { name: '5–6' }))
    expect(onTrack).toHaveBeenCalledWith('vocals', { outputChannelPair: 5 })
    // Choosing a pair closes the menu.
    expect(screen.queryAllByRole('option')).toHaveLength(0)
  })

  it('disables guitar mode with a hover explanation, then shows an anchored completion notice', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const dismiss = vi.fn()
    const { rerender } = render(<PracticeRoom {...practiceRoomProps(song)} guitarSplitPending />)

    const button = screen.getByRole('button', { name: '吉他分轨' })
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('tooltip').textContent).toContain('正在分轨中，请耐心等待')

    rerender(<PracticeRoom {...practiceRoomProps(song)} guitarSplitReady onDismissGuitarSplitReady={dismiss} />)
    expect(screen.getByRole('button', { name: '吉他分轨' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('status').textContent).toContain('吉他分轨已完成')
    fireEvent.click(screen.getByRole('button', { name: '关闭吉他分轨完成提示' }))
    expect(dismiss).toHaveBeenCalledOnce()
  })

  it('shows the muted style on tracks silenced by another track solo without writing mix state', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const { rerender } = render(<PracticeRoom {...practiceRoomProps(song)} />)
    const mButtons = (): HTMLElement[] => screen.getAllByTitle('静音 (M)')
    const styled = (className: string): HTMLElement[] =>
      mButtons().filter((button) => button.classList.contains(className))

    expect(styled('is-implied-muted')).toHaveLength(0)
    expect(styled('active')).toHaveLength(0)

    for (const track of song.practice.tracks) {
      if (track.stemType === 'vocals') track.solo = true
    }
    rerender(<PracticeRoom {...practiceRoomProps(song)} />)

    // Every track except the soloed one looks muted.
    expect(styled('is-implied-muted')).toHaveLength(mButtons().length - 1)
    // The highlight is presentational: nothing is actually muted.
    expect(styled('active')).toHaveLength(0)
    let muted = 0
    for (const track of song.practice.tracks) if (track.muted) muted += 1
    expect(muted).toBe(0)
  })
})

function addTakes(song: ReturnType<typeof fixtureDetail>) {
  song.recordingTracks = ['target', 'solo'].map((id) => ({
    ...createDefaultRecordingTrackState(song.id, id), activeTakeId: `take-${id}`
  }))
  song.recordingTakes = song.recordingTracks.map((track): RecordingTake => ({
    id: track.activeTakeId!, songId: song.id, recordingTrackId: track.id, name: 'Take 1',
    durationMs: song.durationMs, startPositionMs: 0, endPositionMs: song.durationMs,
    playbackRate: 1, pitchSemitones: 0, sampleRate: 48000, channels: 2, alignmentOffsetMs: 0,
    backend: 'wasapi', inputDeviceName: 'Input', inputChannels: [0, 1],
    deviceSnapshot: {
      backend: 'wasapi', inputDeviceId: 'input', inputDeviceName: 'Input', outputDeviceId: 'output',
      outputDeviceName: 'Output', inputChannels: [0, 1], sampleRate: 48000, bufferFrames: 256,
      latencyMs: 0, splitDevices: false, softwareMonitoring: false
    },
    sourceMediaUrl: '/take.wav', previewMediaUrl: '/take.wav', peaksUrl: null,
    interrupted: false, createdAt: '2026-10-11T00:00:00Z'
  }))
}

describe('PracticeRoom recording visibility', () => {
  it('reveals a new track and a new take once, before waveform generation finishes', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    addTakes(song)
    const track = song.recordingTracks[0]!, take = song.recordingTakes[0]!
    const scroll = vi.fn()
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    try {
      const props = practiceRoomProps({ ...song, recordingTracks: [], recordingTakes: [] })
      const { rerender } = render(<PracticeRoom {...props} />)
      const empty = { ...song, recordingTracks: [{ ...track, activeTakeId: null }], recordingTakes: [] }
      rerender(<PracticeRoom {...props} song={empty} />)
      const row = document.querySelector<HTMLElement>('[data-track-order-key="recording:target"]')!
      expect(scroll.mock.contexts[0]).toBe(row)
      expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' })
      const done = vi.fn()
      rerender(<PracticeRoom {...props} song={empty} revealTakeId={take.id} onTakeRevealed={done} />)
      expect(done).not.toHaveBeenCalled()
      const saved = { ...song, recordingTracks: [track], recordingTakes: [take] }
      rerender(<PracticeRoom {...props} song={saved} revealTakeId={take.id} onTakeRevealed={done} />)
      expect(done).toHaveBeenCalledOnce()
      expect(scroll.mock.contexts[1]).toBe(row)
      expect(within(row).getByRole('status').textContent).toContain('已保存')
      expect((within(row).getByRole('combobox') as HTMLSelectElement).value).toBe(take.id)
      expect(row.querySelector('.waveform')?.hasAttribute('data-peaks')).toBe(false)
      const ready = { ...saved, recordingTakes: [{ ...take, peaksUrl: '/recording-peaks' }] }
      rerender(<PracticeRoom {...props} song={ready} revealTakeId={null} onTakeRevealed={done} />)
      expect(row.querySelector('.waveform')?.getAttribute('data-peaks')).toBe('/recording-peaks')
      expect(scroll).toHaveBeenCalledTimes(2)
      expect(done).toHaveBeenCalledOnce()
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('reveals a background take on return and scrolls a zoomed timeline back to the take start', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    addTakes(song)
    const take = song.recordingTakes[0]!
    take.startPositionMs = song.durationMs * 0.25
    const onPatch = vi.fn(), done = vi.fn()
    const props = practiceRoomProps(song)
    render(<PracticeRoom {...props} practice={{ ...song.practice, zoom: 5, scroll: 1 }}
      revealTakeId={take.id} onPatch={onPatch} onTakeRevealed={done} />)
    expect(done).toHaveBeenCalledOnce()
    expect(onPatch).toHaveBeenCalledOnce()
    expect(onPatch.mock.calls[0]![0].scroll).toBeCloseTo((0.25 - 0.02) / 0.8)
  })

  it('hides the old take during a retake and restores it on cancellation without moving the view', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    addTakes(song)
    song.recordingTakes[0]!.peaksUrl = '/previous-peaks'
    const props = practiceRoomProps(song)
    const { rerender } = render(<PracticeRoom {...props} />)
    const row = document.querySelector<HTMLElement>('[data-track-order-key="recording:target"]')!
    row.scrollIntoView = vi.fn()
    const peaks = () => row.querySelector('.waveform')?.getAttribute('data-peaks')
    expect(peaks()).toBe('/previous-peaks')
    rerender(<PracticeRoom {...props} locked recordingState={{ ...props.recordingState, phase: 'recording', recordingTrackId: 'target' }} />)
    expect(peaks()).toBeNull()
    expect(within(row).queryByRole('status')).toBeNull()
    expect(within(row).getByRole('button', { name: '停止并保存录音' })).toBeTruthy()
    rerender(<PracticeRoom {...props} />)
    expect(peaks()).toBe('/previous-peaks')
    expect(row.scrollIntoView).not.toHaveBeenCalled()
  })
})

describe('PracticeRoom mute restoration', () => {
  it('shows the temporary solo without changing the original mix and restores the recorded offset', () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    addTakes(song)
    const take = song.recordingTakes[0]!
    take.alignmentOffsetMs = 25
    take.deviceSnapshot.initialAlignmentOffsetMs = -5.5
    song.recordingTracks[0]!.solo = true
    const vocals = song.practice.tracks.find(t => t.stemType === 'vocals')!
    vocals.muted = true
    const onUpdateTake = vi.fn()
    render(<PracticeRoom {...practiceRoomProps(song)} onUpdateTake={onUpdateTake}
      practice={{ ...song.practice, selectedStem: 'vocals', listen: 'solo' }} />)
    const buttons = (id: string) => document.querySelectorAll(`[data-track-order-key="${id}"] .ms-buttons button`)
    expect(buttons('stem:vocals')[0]!.className).toBe('')
    expect(buttons('stem:vocals')[1]!.className).toBe('active')
    expect(buttons('recording:target')[0]!.className).toBe('is-implied-muted')
    expect(vocals.muted).toBe(true)
    expect(song.recordingTracks[0]!.solo).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '恢复录制时的偏移' }))
    expect(onUpdateTake).toHaveBeenCalledWith(take.id, { alignmentOffsetMs: -5.5 })
  })
  it.each([
    ['stem', false, -6], ['stem', true, -6], ['stem', true, -60],
    ['recording', false, -6], ['recording', true, -6], ['recording', true, -60]
  ] as const)('adds a %s track (muted=%s, gain=%s) to the audible group without releasing other mutes', (kind, muted, gainDb) => {
    const song = fixtureDetail(fixtureSongs[0]!)
    addTakes(song)
    const vocals = song.practice.tracks.find((track) => track.stemType === 'vocals')!
    const drums = song.practice.tracks.find((track) => track.stemType === 'drums')!
    const bass = song.practice.tracks.find((track) => track.stemType === 'bass')!
    drums.solo = true
    song.recordingTracks[1]!.solo = true
    bass.muted = true
    bass.gainDb = -9
    const target = kind === 'stem' ? vocals : song.recordingTracks[0]!
    Object.assign(target, { muted, gainDb })
    const onTrack = vi.fn((stem, patch) => {
      for (const next of patchTrackStates(song.practice.tracks, stem, patch)) {
        Object.assign(song.practice.tracks.find(track => track.stemType === next.stemType)!, next)
      }
    })
    const onRecordingTrack = vi.fn((id, patch) => Object.assign(song.recordingTracks.find((track) => track.id === id)!, patch))
    const onPatch = vi.fn((patch) => {
      for (const next of patch.tracks ?? []) Object.assign(song.practice.tracks.find(track => track.stemType === next.stemType)!, next)
    })
    const props = { ...practiceRoomProps(song), onTrack, onRecordingTrack, onPatch }
    const { rerender } = render(<PracticeRoom {...props} />)
    const key = kind === 'stem' ? 'stem:vocals' : 'recording:target'
    const button = () => document.querySelector(`[data-track-order-key="${key}"] .ms-buttons button`) as HTMLButtonElement
    expect(button().className).toBe(muted ? 'active' : 'is-implied-muted')
    fireEvent.click(button())
    expect(target).toMatchObject({ muted: false, solo: true, gainDb: gainDb <= -60 ? 0 : gainDb })
    expect(drums.solo).toBe(true)
    expect(song.recordingTracks[1]!.solo).toBe(true)
    expect(bass).toMatchObject({ muted: true, gainDb: -9 })
    rerender(<PracticeRoom {...props} />)
    expect(button().className).toBe('')
    const otherMute = document.querySelector('[data-track-order-key="stem:piano"] .ms-buttons button')!
    expect(otherMute.className).toBe('is-implied-muted')
    fireEvent.click(button())
    expect(target.muted).toBe(true)
    rerender(<PracticeRoom {...props} />)
    expect(button().className).toBe('active')
    fireEvent.click(button())
    expect(target.muted).toBe(false)
    expect(drums.solo).toBe(true)
    expect(song.recordingTracks[1]!.solo).toBe(true)
  })
})
