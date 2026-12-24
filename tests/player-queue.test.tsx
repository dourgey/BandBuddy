// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlaybackSong } from '../packages/shared/src/domain.js'
import { PlayerBar } from '../src/renderer/src/components/PlayerBar.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'

const props = {
  practiceMode: true, countInRemaining: 0, locked: false, onToggle: vi.fn(), onSeek: vi.fn(),
  onRestart: vi.fn(), onCycleLoop: vi.fn(), onPractice: vi.fn(), onSelectSong: vi.fn(), onQueueOpenChange: vi.fn()
}
const toggle = () => screen.getByRole('button', { name: '练习歌曲列表' })
const open = () => {
  fireEvent.click(toggle())
  return within(screen.getByRole('dialog', { name: '可练习列表' }))
}
beforeEach(() => {
  vi.clearAllMocks()
  usePlayerStore.getState().loadSong(fixtureDetail(fixtureSongs[0]!))
})
afterEach(() => { cleanup(); usePlayerStore.getState().unload() })

describe('practice playback queue', () => {
  it('windows a large library and never revisits rows during transport clock ticks', () => {
    const rowRead = vi.fn()
    const songs: PlaybackSong[] = Array.from({ length: 5000 }, (_, n) => ({
      ...fixtureSongs[0]!, id: String(n), get title() { rowRead(); return '歌曲 ' + n },
      artist: n === 4997 ? 'Blue Band' : 'Other'
    }))
    render(<PlayerBar {...props} songs={songs} />)
    expect(rowRead).not.toHaveBeenCalled()
    expect(props.onQueueOpenChange).not.toHaveBeenCalled()
    const queue = open()
    expect(props.onQueueOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    expect(queue.getAllByRole('button').length).toBeLessThan(30)
    expect(rowRead.mock.calls.length).toBeLessThan(30)
    rowRead.mockClear()
    for (let i = 1; i <= 10; ++i) act(() => usePlayerStore.getState().setCurrentMs(i * 100))
    expect(rowRead).not.toHaveBeenCalled()
    const list = queue.getByText('歌曲 0').closest('.practice-queue-list')!
    fireEvent.scroll(list, { target: { scrollTop: 52 * 4993 } })
    expect(queue.getByText('歌曲 4999')).toBeTruthy()
    expect(queue.queryByText('歌曲 0')).toBeNull()
    const search = queue.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'band  4997' } })
    expect(list.scrollTop).toBe(0)
    expect(queue.getAllByRole('button')).toHaveLength(1)
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(props.onSelectSong).toHaveBeenCalledExactlyOnceWith('4997')
    expect(props.onQueueOpenChange.mock.calls).toEqual([[true], [false]])
  })

  it('keeps unready items disabled, skips them with arrows and returns focus on Escape', () => {
    render(<PlayerBar {...props} songs={[fixtureSongs[3]!, fixtureSongs[1]!, fixtureSongs[0]!]} />)
    const queue = open()
    const input = queue.getByRole('searchbox')
    expect(document.activeElement).toBe(input)
    expect(queue.getByRole('button', { name: /夜空中最亮的星/ }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(queue.getByRole('button', { name: /Hotel California/ }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(toggle())
    expect(props.onQueueOpenChange.mock.calls).toEqual([[true], [false]])
    expect(props.onSelectSong).not.toHaveBeenCalled()
  })

  it('shows loading, errors and no-match states and releases the open flag on dismissal or unmount', () => {
    const { rerender, unmount } = render(<PlayerBar {...props} queueLoading />)
    const queue = open()
    expect(queue.getByRole('status').textContent).toContain('正在读取')
    rerender(<PlayerBar {...props} queueError="读取歌曲失败" />)
    expect(queue.getByRole('alert').textContent).toContain('读取歌曲失败')
    rerender(<PlayerBar {...props} songs={fixtureSongs} />)
    fireEvent.change(queue.getByRole('searchbox'), { target: { value: 'no-match' } })
    expect(queue.getByRole('status').textContent).toContain('没有匹配')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
    open()
    unmount()
    expect(props.onQueueOpenChange.mock.calls).toEqual([[true], [false], [true], [false]])
  })
})
