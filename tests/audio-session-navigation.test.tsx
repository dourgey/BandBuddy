// @vitest-environment jsdom
import { useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/renderer/src/App.js'
import { installFixtureBridge } from '../src/renderer/src/mock-bridge.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'
import { claimAudioSession, getAudioSession, pauseAudioSession } from '../src/renderer/src/audio-session.js'
import { publishRecordingState, registerRecordingControls } from '../src/renderer/src/recording-session.js'
import { applyAppearance } from '../src/renderer/src/appearance.js'
const events = vi.hoisted(() => ({
  rehearsalMount: vi.fn(), rehearsalDestroy: vi.fn(), rehearsalPause: vi.fn(),
  practicePlay: vi.fn(async () => true), practicePause: vi.fn(), practiceDestroy: vi.fn()
}))
vi.mock('../src/renderer/src/audio-engine.js', () => ({ MultiTrackAudioEngine: class {
  onTime() {} onLoop() {} onEnded() {} onError() {} applyPractice() {} setOutputDevice = async () => undefined
  destroy = events.practiceDestroy; play = events.practicePlay; pause = events.practicePause
} }))
vi.mock('../src/renderer/src/pages/LibraryPage.js', () => ({ LibraryPage: () => <p>测试曲库</p> }))
vi.mock('../src/renderer/src/pages/PracticeRoom.js', () => ({ PracticeRoom: () => <p>测试练习</p> }))
vi.mock('../src/renderer/src/pages/ArsenalPage.js', () => ({ ArsenalPage: () => <p>测试军火库</p> }))
vi.mock('../src/renderer/src/pages/RehearsalRoom.js', () => ({ RehearsalRoom: ({ active, onRecordingLockChange }: { active: boolean; onRecordingLockChange(value: boolean): void }) => {
  useEffect(() => { events.rehearsalMount(); const unregister = registerRecordingControls('rehearsal', { stop: () => window.bandbuddy.rehearsals.stopRecording(), cancel: () => window.bandbuddy.rehearsals.cancelRecording() }); return () => { unregister(); publishRecordingState('rehearsal', { phase: 'idle' }); events.rehearsalDestroy() } }, [])
  return <><button onClick={() => claimAudioSession('rehearsal', '周末排练', events.rehearsalPause)}>开始排练{active ? '可见' : '隐藏'}</button><button onClick={() => { publishRecordingState('rehearsal', { phase: 'recording' }); onRecordingLockChange(true) }}>开始排练录音</button></>
} }))
vi.mock('../src/renderer/src/components/PlayerBar.js', () => ({ PlayerBar: ({ onToggle }: { onToggle(): void }) => <button onClick={onToggle}>切换歌曲播放</button> }))

beforeEach(() => {
  pauseAudioSession()
  vi.clearAllMocks()
  Object.defineProperty(window, 'bandbuddy', { configurable: true, writable: true, value: undefined })
  installFixtureBridge()
  usePlayerStore.getState().loadSong(fixtureDetail(fixtureSongs[0]!))
})
afterEach(() => { cleanup(); pauseAudioSession(); usePlayerStore.getState().unload(); vi.restoreAllMocks() })
const navigate = (name: string): void => { fireEvent.click(screen.getByRole('button', { name, exact: true })) }
const renderApp = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}><App /></QueryClientProvider>)

describe('cross-page audio session navigation', () => {
  it('keeps the running realtime mixer mounted through Arsenal and stops on leaving from either page', async () => {
    const api = window.bandbuddy.realtimeSeparation
    const idle = await api.state()
    const state = vi.spyOn(api, 'state').mockResolvedValue({
      ...idle, config: { ...idle.config, model: 'sprime-v2' }, phase: 'running', message: '分轨播放中'
    })
    const stop = vi.spyOn(api, 'stop')
    const unsubscribe = vi.fn()
    vi.spyOn(api, 'onChanged').mockReturnValue(unsubscribe)
    renderApp()
    await screen.findByText('测试曲库')
    navigate('实时分轨')
    const fader = await screen.findByRole('slider', { name: '人声音量' })
    const page = fader.closest('main')!
    expect(page.hidden).toBe(false)
    expect(page.dataset.active).toBe('true')
    fireEvent.change(fader, { target: { value: '-5.5' } })
    expect(screen.queryByRole('button', { name: '进入军火库' })).toBeNull()
    navigate('军火库')
    await screen.findByText('测试军火库')
    expect(page.isConnected).toBe(true)
    expect(page.hidden).toBe(true)
    expect(screen.queryByRole('slider', { name: '人声音量' })).toBeNull()
    expect(stop).not.toHaveBeenCalled()
    expect(unsubscribe).not.toHaveBeenCalled()
    navigate('实时分轨')
    expect(await screen.findByRole('slider', { name: '人声音量' })).toBe(fader)
    expect((fader as HTMLInputElement).value).toBe('-5.5')
    expect(page.hidden).toBe(false)
    expect(state).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
    navigate('军火库')
    await screen.findByText('测试军火库')
    expect(page.hidden).toBe(true)
    expect(stop).not.toHaveBeenCalled()
    navigate('曲库')
    await screen.findByText('测试曲库')
    expect(stop).toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(page.isConnected).toBe(false)

    stop.mockClear()
    navigate('实时分轨')
    await screen.findByRole('slider', { name: '人声音量' })
    expect(state).toHaveBeenCalledTimes(2)
    navigate('曲库')
    await screen.findByText('测试曲库')
    expect(stop).toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledTimes(2)
  })

  it('opens Arsenal directly without creating or stopping a realtime session', async () => {
    const api = window.bandbuddy.realtimeSeparation
    const state = vi.spyOn(api, 'state')
    const stop = vi.spyOn(api, 'stop')
    renderApp()
    await screen.findByText('测试曲库')
    navigate('军火库')
    await screen.findByText('测试军火库')
    navigate('曲库')
    await screen.findByText('测试曲库')
    expect(state).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  })

  it('visits rooms lazily, preserves their instances and playback across pages/theme, and exposes background controls', async () => {
    renderApp()
    await screen.findByText('测试曲库')
    expect(events.rehearsalMount).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /练功房|藏经阁/ })).toBeNull()
    expect(window.bandbuddy.scores).toBeUndefined()
    navigate('排练房')
    fireEvent.click(await screen.findByRole('button', { name: '开始排练可见' }))
    navigate('军火库')
    await screen.findByText('测试军火库')
    expect(events.rehearsalPause).not.toHaveBeenCalled()
    expect(events.rehearsalDestroy).not.toHaveBeenCalled()
    expect(screen.getByRole('complementary', { name: '后台播放控制' }).textContent).toContain('周末排练')
    act(() => { applyAppearance({ theme: 'dark' }) })
    expect(events.rehearsalPause).not.toHaveBeenCalled()
    expect(events.rehearsalMount).toHaveBeenCalledTimes(1)
    navigate('返回排练房')
    await screen.findByRole('button', { name: '开始排练可见' })
    expect(getAudioSession()?.owner).toBe('rehearsal')
    expect(events.rehearsalMount).toHaveBeenCalledOnce()
    navigate('曲库')
    navigate('暂停排练房播放')
    expect(events.rehearsalPause).toHaveBeenCalledOnce()
    expect(screen.queryByRole('complementary', { name: '后台播放控制' })).toBeNull()
  })

  it('keeps the practice engine playing on navigation and only pauses when another room explicitly starts', async () => {
    renderApp()
    navigate('切换歌曲播放')
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(true))
    events.practicePause.mockClear()
    navigate('排练房')
    await screen.findByRole('button', { name: '开始排练可见' })
    expect(events.practicePause).not.toHaveBeenCalled()
    expect(events.practiceDestroy).not.toHaveBeenCalled()
    expect(screen.getByRole('complementary', { name: '后台播放控制' }).textContent).toContain('练习室正在播放')
    navigate('开始排练可见')
    expect(events.practicePause).toHaveBeenCalledOnce()
    expect(usePlayerStore.getState().playing).toBe(false)
  })

  it('allows recording navigation and appearance changes without stopping recording', async () => {
    const stop = vi.spyOn(window.bandbuddy.rehearsals, 'stopRecording')
    const cancel = vi.spyOn(window.bandbuddy.rehearsals, 'cancelRecording')
    const updateSettings = vi.spyOn(window.bandbuddy.settings, 'update')
    const appearance = vi.spyOn(window.bandbuddy.appearance, 'set')
    renderApp()
    navigate('排练房')
    fireEvent.click(await screen.findByRole('button', { name: '开始排练录音' }))
    expect((screen.getByRole('button', { name: '曲库', exact: true }) as HTMLButtonElement).disabled).toBe(false)
    navigate('曲库')
    await screen.findByText('测试曲库')
    expect(screen.getByRole('complementary', { name: '全局录音控制' })).toBeTruthy()
    expect(events.rehearsalDestroy).not.toHaveBeenCalled()
    navigate('设置')
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('外观')
    expect(dialog.textContent).not.toContain('音频输出')
    fireEvent.click(screen.getByRole('button', { name: '暖纸色' }))
    await waitFor(() => expect(appearance).toHaveBeenCalledWith(expect.objectContaining({ theme: 'warm' })))
    expect(stop).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(updateSettings).not.toHaveBeenCalled()
  })
})
