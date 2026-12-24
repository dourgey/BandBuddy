// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LibraryPage } from '../src/renderer/src/pages/LibraryPage.js'
import { fixtureSongs } from '../src/renderer/src/fixtures.js'

afterEach(cleanup)

function renderRecords(songs = fixtureSongs) {
  const onPlay = vi.fn(), onOpen = vi.fn(), onMenu = vi.fn()
  render(<LibraryPage songs={songs} loading={false} query="" filter="all" layout="list"
    onQuery={vi.fn()} onFilter={vi.fn()} onLayout={vi.fn()} onImport={vi.fn()} onFavorite={vi.fn()}
    onOpen={onOpen} onPlay={onPlay} onMenu={onMenu} />)
  const records = within(screen.getByRole('article', { name: '最近练习唱片' }))
  const button = (name: string) => records.getByRole('button', { name })
  return { records, button, onPlay, onOpen, onMenu }
}

describe('recent practice records', () => {
  it('centers the next record from the right and the previous one from the left without starting playback', () => {
    const { records, button, onOpen, onPlay, onMenu } = renderRecords()
    const first = fixtureSongs[0]!, next = fixtureSongs[1]!, previous = fixtureSongs[2]!
    expect(records.getAllByRole('button', { name: /^切换到 / })).toHaveLength(2)
    expect(button('打开 ' + first.title).getAttribute('aria-current')).toBe('true')
    expect(button('切换到 ' + next.title).dataset.side).toBe('1')
    expect(button('切换到 ' + previous.title).dataset.side).toBe('-1')
    expect(records.getByText('01 / 03')).toBeTruthy()

    fireEvent.click(button('切换到 ' + next.title))
    expect(button('打开 ' + next.title).style.getPropertyValue('--spin')).toBe('-360deg')
    expect(records.getByRole('heading', { name: next.title })).toBeTruthy()
    expect(records.getByTitle(next.artist).textContent).toBe(next.artist)
    fireEvent.click(button('切换到 ' + first.title))
    fireEvent.click(button('切换到 ' + previous.title))
    expect(button('打开 ' + previous.title).style.getPropertyValue('--spin')).toBe('360deg')
    expect(records.getByText('03 / 03')).toBeTruthy()
    expect(onOpen).not.toHaveBeenCalled()
    expect(onPlay).not.toHaveBeenCalled()

    fireEvent.click(button('打开 ' + previous.title))
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(previous)
    fireEvent.click(button('继续练习'))
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(previous)
    fireEvent.click(button('歌曲菜单'))
    expect(onMenu).toHaveBeenCalledExactlyOnceWith(previous)
  })

  it('wraps keyboard and pager navigation and leaves arrow keys in the search field alone', () => {
    const { records, button, onOpen, onPlay } = renderRecords()
    const next = button('下一张唱片')
    const previous = button('上一张唱片')
    expect(fireEvent.keyDown(next, { key: 'ArrowLeft' })).toBe(false)
    expect(records.getByText('03 / 03')).toBeTruthy()
    expect(fireEvent.keyDown(previous, { key: 'ArrowRight' })).toBe(false)
    expect(records.getByText('01 / 03')).toBeTruthy()
    fireEvent.click(previous)
    expect(records.getByText('03 / 03')).toBeTruthy()
    fireEvent.click(next)
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowRight' })
    expect(records.getByText('01 / 03')).toBeTruthy()
    expect(onOpen).not.toHaveBeenCalled()
    expect(onPlay).not.toHaveBeenCalled()
  })

  it('moves with horizontal swipes, suppresses the trailing click and ignores vertical scrolling', () => {
    const { records, button, onOpen } = renderRecords()
    const drag = (target: HTMLElement, dx: number, dy: number) => {
      fireEvent.pointerDown(target, { button: 0, clientX: 100, clientY: 100 })
      fireEvent.pointerUp(target, { button: 0, clientX: 100 + dx, clientY: 100 + dy })
      fireEvent.click(target, { detail: 1 })
    }
    drag(button('打开 ' + fixtureSongs[0]!.title), -80, 5)
    expect(records.getByText('02 / 03')).toBeTruthy()
    drag(button('打开 ' + fixtureSongs[1]!.title), 80, -5)
    expect(records.getByText('01 / 03')).toBeTruthy()
    expect(onOpen).not.toHaveBeenCalled()
    const current = button('打开 ' + fixtureSongs[0]!.title)
    fireEvent.pointerDown(current, { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerUp(current, { button: 0, clientX: 55, clientY: 180 })
    expect(records.getByText('01 / 03')).toBeTruthy()
  })

  it('hides paging for a single record and starts unpracticed songs', () => {
    const song = { ...fixtureSongs[0]!, lastPracticedAt: null }
    const { records, button, onPlay } = renderRecords([song])
    expect(records.queryByRole('button', { name: /上一张唱片|下一张唱片|切换到 / })).toBeNull()
    fireEvent.keyDown(button('打开 ' + song.title), { key: 'ArrowRight' })
    fireEvent.click(button('开始练习'))
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(song)
  })

  it('exposes full long metadata on the recent card even when the song is also listed below', () => {
    const song = {
      ...fixtureSongs[0]!,
      title: '这是一首标题特别特别长并且在卡片中需要省略显示的歌曲',
      artist: '一位名字同样非常非常长的艺术家与他的乐队',
      status: 'processing' as const,
      phase: '正在执行一个名称很长很长的本地音频分轨处理阶段'
    }
    const { records: card, onOpen } = renderRecords([song])
    fireEvent.click(card.getByRole('button', { name: /查看任务/ }))
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(song)
    expect(card.getByTitle(song.title)).toBe(card.getByRole('heading', { name: song.title }))
    for (const text of [song.title, song.artist]) {
      const metadata = card.getByTitle(text)
      expect(metadata.textContent).toBe(text)
      expect(metadata.classList.contains('card-metadata')).toBe(true)
    }
    // The action stays readable. Its tooltip retains the full processing phase.
    expect(card.getByTitle(song.phase).closest('button')).toBe(card.getByRole('button', { name: /查看任务/ }))
    expect(within(screen.getByRole('table', { name: '曲库歌曲' })).getByTitle(song.title)).toBeTruthy()
  })
})
