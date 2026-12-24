// @vitest-environment jsdom
import { Profiler } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RehearsalRoom } from '../src/renderer/src/pages/RehearsalRoom.js'
import { installFixtureBridge } from '../src/renderer/src/mock-bridge.js'
import { fixtureDetail, fixtureRehearsal, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { getRecordingSession, isRecordingLocked, publishRecordingState } from '../src/renderer/src/recording-session.js'
import { getAudioSession, releaseAudioSession } from '../src/renderer/src/audio-session.js'
import type { AppSettings, RecordingMeter, SongDetail } from '../packages/shared/src/domain.js'
import type { RehearsalRecordingState, RehearsalRecordingTake, RehearsalTimeline, RehearsalTimelinePosition } from '../packages/shared/src/rehearsal.js'
import { rehearsalTimelinePosition } from '../packages/shared/src/rehearsal.js'

const engine = vi.hoisted(() => ({
  configure: vi.fn(async (_configuration: { timeline: RehearsalTimeline }) => {}),
  play: vi.fn(async () => true), pause: vi.fn(), stop: vi.fn(async () => {}), seek: vi.fn(async () => {}), destroy: vi.fn(), setVisualActive: vi.fn(),
  previousItemStart: () => 0, nextItemStart: () => 5000, isPlaying: false, positionMs: 0,
  timeline: null as RehearsalTimeline | null,
  listener: null as ((position: RehearsalTimelinePosition, playing: boolean) => void) | null
}))
vi.mock('../src/renderer/src/rehearsal-audio-engine.js', () => ({ RehearsalAudioEngine: class {
  constructor() { return engine }
} }))
Object.assign(engine, { onTime: (listener: typeof engine.listener) => { engine.listener = listener }, onEnded: () => {}, onError: () => {} })
vi.mock('../src/renderer/src/components/ui/confirm.js', () => ({ confirmAction: vi.fn(async () => true), promptAction: vi.fn(async () => null) }))

let nativeState: RehearsalRecordingState
let stateListener: ((state: RehearsalRecordingState) => void) | null
let meterListener: ((meter: RecordingMeter) => void) | null
let trackId: string
let settings: AppSettings
const props = { onActiveChange: vi.fn(), onOpenSongSettings: vi.fn(), onRecordingLockChange: vi.fn(), onToast: vi.fn() }
const sendState = (patch: Partial<RehearsalRecordingState>) => {
  nativeState = { ...nativeState, ...patch }
  stateListener?.(nativeState)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(async () => {
  vi.clearAllMocks()
  publishRecordingState('practice', { phase: 'idle' })
  publishRecordingState('rehearsal', { phase: 'idle' })
  stateListener = null
  meterListener = null
  engine.timeline = null
  engine.isPlaying = false
  engine.configure.mockImplementation(async ({ timeline }) => { engine.timeline = timeline })
  engine.setVisualActive.mockImplementation((active: boolean) => {
    if (active && engine.timeline) engine.listener?.(rehearsalTimelinePosition(engine.timeline, 0), false)
  })
  Object.defineProperty(window, 'bandbuddy', { configurable: true, writable: true, value: undefined })
  installFixtureBridge()
  trackId = (await window.bandbuddy.rehearsals.createTrack(fixtureRehearsal.id)).id
  settings = await window.bandbuddy.settings.get()
  nativeState = await window.bandbuddy.rehearsals.recordingState()
  vi.spyOn(window.bandbuddy.rehearsals, 'recordingState').mockImplementation(async () => nativeState)
  vi.spyOn(window.bandbuddy.rehearsals, 'onRecordingState').mockImplementation((listener) => { stateListener = listener; return () => { stateListener = null } })
  vi.spyOn(window.bandbuddy.rehearsals, 'onMeter').mockImplementation((listener) => { meterListener = listener; return () => { meterListener = null } })
  vi.spyOn(window.bandbuddy.rehearsals, 'startRecording').mockImplementation(async () => {
    sendState({ phase: 'recording', rehearsalId: fixtureRehearsal.id, recordingTrackId: trackId, sessionId: 'native-session', timelinePositionMs: 1000, message: '正在录音' })
    return { sessionId: 'native-session' }
  })
  vi.spyOn(window.bandbuddy.rehearsals, 'pauseRecording').mockImplementation(async () => { sendState({ phase: 'paused', message: '已暂停' }) })
  vi.spyOn(window.bandbuddy.rehearsals, 'resumeRecording').mockImplementation(async () => { sendState({ phase: 'recording', message: '正在录音' }) })
  vi.spyOn(window.bandbuddy.rehearsals, 'stopRecording').mockImplementation(async () => { sendState({ phase: 'idle', message: '' }); return null })
  vi.spyOn(window.bandbuddy.rehearsals, 'cancelRecording').mockImplementation(async () => { sendState({ phase: 'idle', message: '' }) })
})

afterEach(() => {
  cleanup()
  publishRecordingState('practice', { phase: 'idle' })
  publishRecordingState('rehearsal', { phase: 'idle' })
  const audio = getAudioSession()
  if (audio) releaseAudioSession(audio.owner)
  vi.restoreAllMocks()
})

async function openRoom() {
  const rendered = render(<RehearsalRoom {...props} settings={settings} active />)
  await screen.findByText('排练队列')
  return rendered
}
async function startRecording() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '录制', exact: true })) })
  await waitFor(() => expect(window.bandbuddy.rehearsals.startRecording).toHaveBeenCalledOnce())
}

describe('saving a rehearsal draft before navigation and recording', () => {
  it('exposes a close-time save that rejects stale or failed writes and clears the handle on unmount', async () => {
    const saveRef: { current: (() => Promise<boolean>) | null } = { current: null }
    const old = deferred<typeof fixtureRehearsal>()
    const save = vi.spyOn(window.bandbuddy.rehearsals, 'save')
      .mockReturnValueOnce(old.promise)
      .mockRejectedValueOnce(new Error('disk full'))
    const room = render(<RehearsalRoom {...props} settings={settings} saveRef={saveRef} />)
    const name = await screen.findByLabelText('编排单名称')
    expect(await saveRef.current!()).toBe(true)
    expect(save).not.toHaveBeenCalled()
    fireEvent.change(name, { target: { value: '第一版' } })
    let pending!: Promise<boolean>
    await act(async () => { pending = saveRef.current!() })
    expect(save).toHaveBeenCalledOnce()
    fireEvent.change(name, { target: { value: '最后一版' } })
    old.resolve({ ...fixtureRehearsal, name: '第一版' })
    expect(await pending).toBe(false)
    await act(async () => { expect(await saveRef.current!()).toBe(false) })
    await act(async () => { expect(await saveRef.current!()).toBe(true) })
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ name: '最后一版' }))
    room.unmount()
    expect(saveRef.current).toBeNull()
  })

  it('keeps a failed draft through a track refresh and permits switching sets after retry', async () => {
    const api = window.bandbuddy.rehearsals
    const [first] = await api.list()
    const other = { ...first!, id: crypto.randomUUID(), name: '另一个编排单' }
    vi.spyOn(api, 'list').mockResolvedValue([first!, other])
    const get = vi.spyOn(api, 'get')
    const save = vi.spyOn(api, 'save').mockRejectedValueOnce(new Error('disk full'))
    await openRoom()
    const name = screen.getByLabelText('编排单名称') as HTMLInputElement
    const switchSet = async () => {
      fireEvent.click(screen.getByRole('combobox', { name: '选择排练编排单' }))
      await act(async () => { fireEvent.click(screen.getByRole('option', { name: other.name })) })
    }
    fireEvent.change(name, { target: { value: '未保存的新名字' } })
    await switchSet()
    expect(get).not.toHaveBeenCalledWith(other.id)
    expect(screen.getByRole('alert').textContent).toContain('改动只保留在当前页面')
    await act(async () => { fireEvent.blur(screen.getByLabelText('录音轨名称'), { target: { value: '新轨道名' } }) })
    expect(screen.getByDisplayValue('新轨道名')).toBeTruthy()
    expect(name.value).toBe('未保存的新名字')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试保存' })) })
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ name: '未保存的新名字' }))
    expect(screen.queryByRole('alert')).toBeNull()
    get.mockResolvedValueOnce({ ...fixtureRehearsal, ...other })
    await switchSet()
    expect((screen.getByLabelText('编排单名称') as HTMLInputElement).value).toBe(other.name)
    expect(save).toHaveBeenCalledTimes(2)
  })

  it.each(['failure', 'success'])('ignores a stale save %s and shares one pending write between actions', async outcome => {
    const api = window.bandbuddy.rehearsals
    const old = deferred<typeof fixtureRehearsal>()
    const save = vi.spyOn(api, 'save').mockReturnValueOnce(old.promise)
    const create = vi.spyOn(api, 'create')
    const duplicate = vi.spyOn(api, 'duplicate')
    await openRoom()
    const name = screen.getByLabelText('编排单名称') as HTMLInputElement
    fireEvent.change(name, { target: { value: '旧版本' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '新建' })) })
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(save).toHaveBeenCalledOnce()
    fireEvent.change(name, { target: { value: '新版本' } })
    await act(async () => {
      if (outcome === 'failure') old.reject(new Error('disk full'))
      else old.resolve({ ...fixtureRehearsal, name: '旧版本' })
    })
    expect(name.value).toBe('新版本')
    expect(create).not.toHaveBeenCalled()
    expect(duplicate).not.toHaveBeenCalled()
    expect(props.onToast).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: '设置' })[0]!) })
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ name: '新版本' }))
    expect(props.onOpenSongSettings).toHaveBeenCalledOnce()
  })

  it('releases recording preparation after save failure and retries on the next recording attempt', async () => {
    const save = vi.spyOn(window.bandbuddy.rehearsals, 'save').mockRejectedValueOnce(new Error('disk full'))
    await openRoom()
    fireEvent.change(screen.getByLabelText('编排单名称'), { target: { value: '待录音' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '录制' })) })
    expect(window.bandbuddy.rehearsals.startRecording).not.toHaveBeenCalled()
    expect(isRecordingLocked()).toBe(false)
    expect(screen.getByRole('button', { name: '重试保存' })).toBeTruthy()
    await startRecording()
    expect(save).toHaveBeenCalledTimes(2)
    expect(getRecordingSession()?.phase).toBe('recording')
  })
})

describe('rehearsal recording survives navigation', () => {
  it('keeps native recording and stable global controls across hiding, pause/resume, settings refresh and stopping', async () => {
    const rendered = await openRoom()
    await startRecording()
    const controls = getRecordingSession()!.controls!
    engine.configure.mockClear()
    engine.pause.mockClear()
    rendered.rerender(<RehearsalRoom {...props} settings={{ ...settings, audioOutputDeviceId: 'another-output' }} active={false} />)
    expect(getRecordingSession()).toMatchObject({ owner: 'rehearsal', phase: 'recording' })
    expect(engine.configure).not.toHaveBeenCalled()
    expect(engine.pause).not.toHaveBeenCalled()
    expect(engine.destroy).not.toHaveBeenCalled()
    expect(window.bandbuddy.rehearsals.stopRecording).not.toHaveBeenCalled()
    expect(window.bandbuddy.rehearsals.cancelRecording).not.toHaveBeenCalled()

    await act(async () => { await controls.pause?.() })
    expect(window.bandbuddy.rehearsals.pauseRecording).toHaveBeenCalledOnce()
    expect(getRecordingSession()).toMatchObject({ phase: 'paused', controls })
    expect(isRecordingLocked()).toBe(true)
    await act(async () => { await controls.resume?.() })
    expect(window.bandbuddy.rehearsals.resumeRecording).toHaveBeenCalledOnce()
    expect(getRecordingSession()?.phase).toBe('recording')

    const stopResult = deferred<RehearsalRecordingTake | null>()
    vi.mocked(window.bandbuddy.rehearsals.stopRecording).mockImplementationOnce(async () => {
      sendState({ phase: 'stopping', message: '正在保存' })
      return stopResult.promise
    })
    let stopping: Promise<void> | void
    await act(async () => { stopping = controls.stop() })
    expect(getRecordingSession()?.phase).toBe('stopping')
    expect(isRecordingLocked()).toBe(true)
    expect(engine.configure).not.toHaveBeenCalled()
    await act(async () => { sendState({ phase: 'idle', message: '' }); stopResult.resolve(null); await stopping })
    expect(window.bandbuddy.rehearsals.stopRecording).toHaveBeenCalledOnce()
    expect(getRecordingSession()).toBeNull()
    expect(window.bandbuddy.rehearsals.startRecording).toHaveBeenCalledOnce()
  })

  it('suppresses hidden meter and position renders and restores the latest native position on return', async () => {
    const commits = vi.fn()
    const content = (active: boolean) => <Profiler id="rehearsal" onRender={commits}><RehearsalRoom {...props} settings={settings} active={active} /></Profiler>
    const rendered = render(content(true))
    await screen.findByText('排练队列')
    await startRecording()
    rendered.rerender(content(false))
    commits.mockClear()
    act(() => {
      for (let index = 0; index < 30; index++) {
        sendState({ phase: 'recording', timelinePositionMs: 6000 + index })
        meterListener?.({ peak: [0.87], rms: [0.4], clipped: false, sourcePositionMs: 6000 + index, recording: true })
      }
    })
    expect(commits).not.toHaveBeenCalled()
    rendered.rerender(content(true))
    expect((screen.getByRole('slider', { name: '排练总进度' }) as HTMLInputElement).value).toBe('6029')
    expect(rendered.container.querySelector<HTMLElement>('.record-track-icon i')?.style.height).toBe('87%')
    expect(window.bandbuddy.rehearsals.startRecording).toHaveBeenCalledOnce()
  })

  it.each(['starting', 'paused', 'stopping'])('blocks rehearsal playback, seeking, recording and structure changes while practice owns %s', async (phase) => {
    publishRecordingState('practice', { phase, message: '歌曲录音占用设备' })
    const rendered = await openRoom()
    expect(getRecordingSession()?.owner).toBe('practice')
    expect(screen.queryByRole('button', { name: '录制', exact: true })).toBeNull()
    for (const name of ['播放', '前进 5 秒', '停止并归零', '添加衔接', '添加录音轨']) {
      const button = screen.getByRole('button', { name, exact: true }) as HTMLButtonElement
      expect(button.disabled).toBe(true)
      fireEvent.click(button)
    }
    const slider = screen.getByRole('slider', { name: '排练总进度' }) as HTMLInputElement
    expect(slider.disabled).toBe(true)
    fireEvent.change(slider, { target: { value: '12000' } })
    expect((screen.getByRole('textbox', { name: '编排单名称' }) as HTMLInputElement).disabled).toBe(true)
    rendered.rerender(<RehearsalRoom {...props} settings={{ ...settings, audioOutputDeviceId: 'blocked-output' }} active />)
    expect(engine.configure).not.toHaveBeenCalled()
    expect(engine.play).not.toHaveBeenCalled()
    expect(engine.seek).not.toHaveBeenCalled()
    expect(window.bandbuddy.rehearsals.startRecording).not.toHaveBeenCalled()
  })

  it('cancels a hidden recording through the registered IPC control and releases a failed recording without disabling navigation', async () => {
    const rendered = await openRoom()
    await startRecording()
    const controls = getRecordingSession()!.controls!
    rendered.rerender(<RehearsalRoom {...props} settings={settings} active={false} />)
    await act(async () => { await controls.cancel() })
    expect(window.bandbuddy.rehearsals.cancelRecording).toHaveBeenCalledOnce()
    expect(getRecordingSession()).toBeNull()
    act(() => { sendState({ phase: 'failed', error: 'DEVICE_DISCONNECTED', message: '设备断开' }) })
    expect(isRecordingLocked()).toBe(false)
    expect(props.onToast).toHaveBeenCalled()
    rendered.rerender(<RehearsalRoom {...props} settings={settings} active />)
    expect((screen.getByRole('button', { name: '播放', exact: true }) as HTMLButtonElement).disabled).toBe(false)
    expect(engine.destroy).not.toHaveBeenCalled()
  })

  it('ignores delayed initial idle state and prevents a cancelled preflight from clearing a newly started reservation', async () => {
    const initial = deferred<RehearsalRecordingState>()
    vi.mocked(window.bandbuddy.rehearsals.recordingState).mockReturnValueOnce(initial.promise)
    await openRoom()
    const get = vi.spyOn(window.bandbuddy.library, 'get')
    const first = deferred<SongDetail | null>()
    get.mockReturnValueOnce(first.promise)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '录制', exact: true })) })
    expect(getRecordingSession()?.phase).toBe('starting')
    await act(async () => { initial.resolve(nativeState) })
    expect(getRecordingSession()?.phase).toBe('starting')
    await act(async () => { await getRecordingSession()!.controls!.cancel() })
    expect(isRecordingLocked()).toBe(false)
    expect(window.bandbuddy.rehearsals.startRecording).not.toHaveBeenCalled()

    const second = deferred<SongDetail | null>()
    get.mockReturnValueOnce(second.promise)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '录制', exact: true })) })
    expect(getRecordingSession()?.phase).toBe('starting')
    await act(async () => { first.resolve(fixtureDetail(fixtureSongs[0]!)) })
    expect(getRecordingSession()?.phase).toBe('starting')
    expect(window.bandbuddy.rehearsals.startRecording).not.toHaveBeenCalled()
    await act(async () => { second.resolve(fixtureDetail(fixtureSongs[0]!)) })
    await waitFor(() => expect(window.bandbuddy.rehearsals.startRecording).toHaveBeenCalledOnce())
    expect(getRecordingSession()).toMatchObject({ owner: 'rehearsal', phase: 'recording' })
  })

  it('clears a failed native recording while hidden and restores usable playback controls', async () => {
    const rendered = await openRoom()
    await startRecording()
    rendered.rerender(<RehearsalRoom {...props} settings={settings} active={false} />)
    act(() => { sendState({ phase: 'failed', error: 'DEVICE_DISCONNECTED', message: '声卡已断开' }) })
    expect(getRecordingSession()).toBeNull()
    expect(isRecordingLocked()).toBe(false)
    expect(props.onToast).toHaveBeenCalled()
    rendered.rerender(<RehearsalRoom {...props} settings={settings} active />)
    expect((screen.getByRole('button', { name: '播放', exact: true }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByRole('button', { name: '录制', exact: true })).toBeTruthy()
    expect(engine.destroy).not.toHaveBeenCalled()
  })

  it('retries cancellation when the native preparation acknowledgement arrives after an earlier empty cancel', async () => {
    const started = deferred<{ sessionId: string }>()
    vi.mocked(window.bandbuddy.rehearsals.startRecording).mockReturnValueOnce(started.promise)
    vi.mocked(window.bandbuddy.rehearsals.cancelRecording).mockResolvedValueOnce(undefined)
    await openRoom()
    await startRecording()
    expect(getRecordingSession()?.phase).toBe('starting')
    await act(async () => { await getRecordingSession()!.controls!.cancel() })
    expect(window.bandbuddy.rehearsals.cancelRecording).toHaveBeenCalledOnce()
    expect(isRecordingLocked()).toBe(true)
    await act(async () => {
      sendState({ phase: 'preparing', rehearsalId: fixtureRehearsal.id, recordingTrackId: trackId, sessionId: 'late-native', message: '准备中' })
    })
    expect(window.bandbuddy.rehearsals.cancelRecording).toHaveBeenCalledTimes(2)
    await act(async () => { started.reject(new Error('RECORDING_CANCELLED')) })
    expect(getRecordingSession()).toBeNull()
    expect(window.bandbuddy.rehearsals.resumeRecording).not.toHaveBeenCalled()
  })
})
