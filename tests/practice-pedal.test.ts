// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { usePedal } from '../src/renderer/src/components/use-pedal.js'

it('learns one action per switch, ignores holds and recording, and detaches on disconnect', async () => {
  const input = Object.assign(new EventTarget(), { id: 'pedal', name: 'Controller' })
  const access = Object.assign(new EventTarget(), { inputs: new Map([[input.id, input]]) })
  const original = Object.getOwnPropertyDescriptor(navigator, 'requestMIDIAccess')
  Object.defineProperty(navigator, 'requestMIDIAccess', { configurable: true, value: async () => access })
  const actions = { 播放暂停: vi.fn(), 回到起点: vi.fn(), 上一段: vi.fn(), 下一段: vi.fn(), 切换伴奏: vi.fn() }
  const midi = (value: number) => act(() => {
    input.dispatchEvent(Object.assign(new Event('midimessage'), { data: Uint8Array.of(176, 64, value) }))
  })
  const hook = renderHook((locked: boolean) => usePedal(locked, actions), { initialProps: false })
  try {
    await act(async () => hook.result.current.toggle())
    act(() => hook.result.current.learn('下一段'))
    midi(127)
    midi(127)
    expect(actions.下一段).not.toHaveBeenCalled()
    midi(0)
    midi(127)
    midi(127)
    expect(actions.下一段).toHaveBeenCalledOnce()
    midi(0)
    act(() => hook.result.current.learn('上一段'))
    midi(127)
    midi(0)
    expect(hook.result.current.bindings.下一段).toBeUndefined()
    hook.rerender(true)
    midi(127)
    midi(0)
    expect(actions.上一段).not.toHaveBeenCalled()
    hook.rerender(false)
    midi(127)
    midi(0)
    expect(actions.上一段).toHaveBeenCalledOnce()
    await act(async () => hook.result.current.toggle())
    midi(127)
    expect(actions.上一段).toHaveBeenCalledOnce()
  } finally {
    hook.unmount()
    if (original) Object.defineProperty(navigator, 'requestMIDIAccess', original)
    else Reflect.deleteProperty(navigator, 'requestMIDIAccess')
    localStorage.removeItem('bandbuddy.practice.midi.v1')
  }
})
