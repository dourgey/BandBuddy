// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArsenalCommand, ArsenalMonitorState, MonitorMode } from '@shared/arsenal.js'
import { RealtimeArsenalMonitor } from '../src/renderer/src/pages/RealtimeArsenalMonitor.js'
import { resetArsenalWorkspace, useArsenal } from '../src/renderer/src/arsenal/workspace-store.js'

const onOpen = vi.fn()
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const show = (recording = false) => <RealtimeArsenalMonitor recording={recording} onOpen={onOpen} outputName="耳机" outputEndpointId="phone" />
const initial = useArsenal.getInitialState()
const monitor = vi.fn(async ({ mode }: { mode: MonitorMode }) => ({ ...initial.monitor, mode, active: mode !== 'off' }))
const command = vi.fn(async (_input: ArsenalCommand) => ({ ...initial.workspace, draft: { ...initial.draft, name: '清音' } }))

beforeEach(() => {
  resetArsenalWorkspace()
  vi.stubGlobal('bandbuddy', { arsenal: {
    command, monitor, list: async () => initial.library,
    monitorState: async () => initial.monitor, onMonitor: () => () => {}
  } })
})
afterEach(() => { cleanup(); resetArsenalWorkspace(); vi.unstubAllGlobals(); vi.clearAllMocks() })

function setState(state: Partial<ArsenalMonitorState>, quick?: 'recording' | 'looping') {
  act(() => useArsenal.setState({
    monitor: { ...initial.monitor, active: true, mode: 'wet', ...state },
    workspace: { ...initial.workspace, quick: { recording: quick === 'recording', looping: quick === 'looping', durationMs: 1000 } }
  }))
}

describe('realtime Arsenal controls', () => {
  it('only opens the input on request and leaves the monitor untouched when navigating', async () => {
    const view = render(show())
    await screen.findByText('音色 · 清音')
    expect(monitor).not.toHaveBeenCalled()
    expect(command).toHaveBeenCalledOnce()
    fireEvent.click(button('干声监听'))
    await screen.findByText('干声监听中')
    fireEvent.click(button('效果监听'))
    await screen.findByText('效果监听中')
    expect(monitor).toHaveBeenLastCalledWith({ mode: 'wet', chain: initial.draft.chain })
    fireEvent.click(button('进入军火库'))
    expect(onOpen).toHaveBeenCalledOnce()
    view.unmount()
    expect(monitor).toHaveBeenCalledTimes(2)
    render(show())
    fireEvent.click(button('关闭监听'))
    await screen.findByText('监听已关闭')
    expect(monitor).toHaveBeenLastCalledWith({ mode: 'off', chain: initial.draft.chain })
  })

  it('does not take over a recording track or a live recording session', async () => {
    const view = render(show())
    await screen.findByText('监听已关闭')
    setState({ trackId: 'track-1' })
    expect(screen.getByText('录音轨监听中')).toBeTruthy()
    for (const name of ['关闭监听', '干声监听', '效果监听']) {
      expect(button(name).disabled).toBe(true)
      fireEvent.click(button(name))
    }
    setState({ trackId: null })
    view.rerender(show(true))
    expect(button('关闭监听').disabled).toBe(true)
    expect(monitor).not.toHaveBeenCalled()
  })

  it('allows ending quick recording, DI looping or tuner mute without restarting monitoring', async () => {
    render(show())
    await screen.findByText('监听已关闭')
    setState({}, 'recording')
    expect(button('关闭监听').disabled).toBe(true)
    fireEvent.click(button('停止并保存快录'))
    await waitFor(() => expect(button('关闭监听').disabled).toBe(false))
    expect(command).toHaveBeenLastCalledWith({ action: 'stopRecord' })
    setState({}, 'looping')
    fireEvent.click(button('停止 DI 循环'))
    await waitFor(() => expect(screen.queryByText('DI 循环中')).toBeNull())
    expect(command).toHaveBeenLastCalledWith({ action: 'stopLoop' })
    setState({ tunerActive: true })
    expect(screen.getByText('调音静音')).toBeTruthy()
    fireEvent.click(button('退出调音'))
    await waitFor(() => expect(command).toHaveBeenLastCalledWith({ action: 'tuner', enabled: false }))
    expect(monitor).not.toHaveBeenCalled()
  })

  it('explains routing and monitor errors, preferring endpoint IDs over device aliases', async () => {
    render(show())
    await screen.findByText('监听已关闭')
    setState({ outputName: '耳机 1/2', outputEndpointId: 'PHONE', backend: 'wasapi-shared' })
    expect(screen.queryByText(/同一输出设备/)).toBeNull()
    setState({ outputName: '声卡', outputEndpointId: 'different', backend: 'asio' })
    expect(screen.getByText(/同一输出设备/)).toBeTruthy()
    expect(screen.getByText(/WASAPI 共享模式/)).toBeTruthy()
    setState({ active: false, mode: 'off', error: '声卡已断开' })
    expect(screen.getByRole('alert').textContent).toContain('声卡已断开')
    expect(monitor).not.toHaveBeenCalled()
  })

  it('does not show unavailable controls without the Arsenal bridge', () => {
    vi.stubGlobal('bandbuddy', {})
    const view = render(show())
    expect(view.container.childElementCount).toBe(0)
  })
})
