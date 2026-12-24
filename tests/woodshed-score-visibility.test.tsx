// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MusicXmlScore } from '../src/renderer/src/woodshed/MusicXmlScore.js'
import { WoodshedActive } from '../src/renderer/src/woodshed/activity.js'

const score = vi.hoisted(() => ({ load: vi.fn(), render: vi.fn(), clear: vi.fn() }))
vi.mock('opensheetmusicdisplay', () => ({
  OpenSheetMusicDisplay: class {
    EngravingRules = {}
    Sheet = { Instruments: [] }
    IsReadyToRender = () => true
    load = score.load
    render = score.render
    clear = score.clear
  }
}))

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('defers hidden and zero-width notation, including a load completed after leaving the room', async () => {
  let width = 0
  let resized!: () => void
  let finish!: () => void
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback }
    observe() {}
    disconnect() {}
  })
  score.load.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const room = (active: boolean) => <WoodshedActive.Provider value={active}>
    <MusicXmlScore xml="<score-partwise/>" label="节拍练习" />
  </WoodshedActive.Provider>
  const view = render(room(true))
  await act(() => vi.dynamicImportSettled())
  expect(score.load).not.toHaveBeenCalled()
  width = 640
  act(() => resized())
  await waitFor(() => expect(score.load).toHaveBeenCalledOnce())
  view.rerender(room(false))
  await act(async () => finish())
  expect(score.render).not.toHaveBeenCalled()
  view.rerender(room(true))
  await waitFor(() => expect(score.render).toHaveBeenCalledOnce())
  view.rerender(room(false))
  width = 0
  act(() => resized())
  width = 640
  view.rerender(room(true))
  expect(score.clear).not.toHaveBeenCalled()
  expect(score.render).toHaveBeenCalledOnce()
  view.rerender(room(false))
  width = 800
  act(() => resized())
  expect(score.render).toHaveBeenCalledOnce()
  view.rerender(room(true))
  await waitFor(() => expect(score.render).toHaveBeenCalledTimes(2))
  expect(score.load).toHaveBeenCalledOnce()
})
