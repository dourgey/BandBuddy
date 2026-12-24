// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LibraryPageInput } from '@shared/domain.js'
import { LibraryPage } from '../src/renderer/src/pages/LibraryPage.js'
import { fixtureSongs } from '../src/renderer/src/fixtures.js'
import { recentWindow } from '../src/renderer/src/library-queries.js'

const callbacks = () => ({ onQuery: vi.fn(), onFilter: vi.fn(), onLayout: vi.fn(), onImport: vi.fn(), onOpen: vi.fn(), onPlay: vi.fn(), onFavorite: vi.fn(), onMenu: vi.fn(), onPage: vi.fn(), onRecentPage: vi.fn() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem('bandbuddy.library.recentExpanded') })

function mockRecent(songs = fixtureSongs) {
  const listPage = vi.fn(async ({ offset = 0, limit = 50 }: LibraryPageInput) => ({
    items: songs.slice(offset, offset + limit), total: songs.length, offset, limit
  }))
  vi.stubGlobal('bandbuddy', { library: { listPage } })
  return listPage
}

describe('recent record window', () => {
  it.each([
    { index: 0, order: [0, 1, 6], reads: [[0, 3], [6, 1]] },
    { index: 3, order: [3, 4, 2], reads: [[2, 3]] },
    { index: 6, order: [6, 0, 5], reads: [[5, 3], [0, 1]] }
  ])('loads only the current, next and previous records at position $index', async ({ index, order, reads }) => {
    const read = mockRecent()
    const page = await recentWindow(index)
    expect(page.offset).toBe(index)
    expect(page.total).toBe(7)
    expect(page.items).toEqual(order.map(i => fixtureSongs[i]))
    expect(read.mock.calls).toEqual(reads.map(([offset, limit]) => [{ query: '', filter: 'recent', offset, limit }]))
  })

  it('restores the first record with its actual left neighbor after the last record is removed', async () => {
    mockRecent(fixtureSongs.slice(0, 6))
    const page = await recentWindow(6)
    expect(page).toMatchObject({ total: 6, offset: 0 })
    expect(page.items).toEqual([fixtureSongs[0], fixtureSongs[1], fixtureSongs[5]])
  })

  it.each([0, 1, 2, 3])('returns all %i records for local navigation without duplicating neighbors', async count => {
    const songs = fixtureSongs.slice(0, count)
    const read = mockRecent(songs)
    expect(await recentWindow(0)).toEqual({ total: count, offset: 0, limit: 3, items: songs })
    expect(read).toHaveBeenCalledOnce()
  })
})

describe('library paging and input', () => {
  it('waits for Chinese composition to finish and debounces the completed query', () => {
    vi.useFakeTimers()
    const handlers = callbacks()
    render(<LibraryPage songs={fixtureSongs} loading={false} query="" filter="all" layout="list" {...handlers} />)
    const input = screen.getByRole('textbox', { name: '搜索歌曲或艺术家' })
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'zhong' } })
    act(() => { vi.advanceTimersByTime(500) })
    expect(handlers.onQuery).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '中国' } })
    fireEvent.compositionEnd(input)
    act(() => { vi.advanceTimersByTime(149) })
    expect(handlers.onQuery).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(handlers.onQuery).toHaveBeenCalledExactlyOnceWith('中国')
  })
  it('keeps recent practice independent of an empty search and pages both sections', () => {
    const handlers = callbacks()
    render(<LibraryPage songs={[]} recentSongs={fixtureSongs.slice(0, 3)} recentTotal={7} recentOffset={3} total={100} offset={50} pageSize={50} loading={false} query="找不到" filter="all" layout="list" {...handlers} />)
    const records = within(screen.getByRole('article', { name: '最近练习唱片' }))
    expect(records.getByText('04 / 07')).toBeTruthy()
    expect(screen.getByText('没有找到匹配的歌曲，试试其他关键词或筛选条件。')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: '上一页' }))
    expect(handlers.onPage).toHaveBeenCalledWith(0)
    fireEvent.click(records.getByRole('button', { name: '下一张唱片' }))
    expect(handlers.onRecentPage).toHaveBeenCalledExactlyOnceWith(4)
    expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('wraps across server windows using the visible left and right records and arrow keys', async () => {
    mockRecent()
    const handlers = callbacks()
    const page = async (index: number) => {
      const recent = await recentWindow(index)
      return <LibraryPage songs={fixtureSongs} recentSongs={recent.items} recentTotal={recent.total} recentOffset={recent.offset}
        loading={false} query="" filter="all" layout="list" {...handlers} />
    }
    const view = render(await page(0))
    const carousel = screen.getByRole('article', { name: '最近练习唱片' })
    const records = within(carousel)
    const left = records.getByRole('button', { name: '切换到 ' + fixtureSongs[6]!.title })
    expect(left.dataset.side).toBe('-1')
    fireEvent.click(left)
    expect(handlers.onRecentPage).toHaveBeenLastCalledWith(6)
    view.rerender(await page(6))
    expect(records.getByText('07 / 07')).toBeTruthy()
    expect(records.getByRole('heading', { name: fixtureSongs[6]!.title })).toBeTruthy()
    const right = records.getByRole('button', { name: '切换到 ' + fixtureSongs[0]!.title })
    expect(right.dataset.side).toBe('1')
    fireEvent.click(right)
    expect(handlers.onRecentPage).toHaveBeenLastCalledWith(0)
    view.rerender(await page(0))
    fireEvent.keyDown(records.getByRole('button', { name: '下一张唱片' }), { key: 'ArrowLeft' })
    view.rerender(await page(6))
    fireEvent.keyDown(records.getByRole('button', { name: '上一张唱片' }), { key: 'ArrowRight' })
    expect(handlers.onRecentPage.mock.calls).toEqual([[6], [0], [6], [0]])
    expect(handlers.onPage).not.toHaveBeenCalled()
    expect(handlers.onOpen).not.toHaveBeenCalled()
    expect(handlers.onPlay).not.toHaveBeenCalled()
  })
  it('omits the carousel without history and keeps the import action available in an empty library', () => {
    const handlers = callbacks()
    const page = (songs: typeof fixtureSongs) => <LibraryPage songs={songs} recentSongs={[]} recentTotal={0}
      loading={false} query="" filter="all" layout="list" {...handlers} />
    const view = render(page(fixtureSongs))
    expect(screen.queryByRole('article')).toBeNull()
    expect(screen.getByRole('table', { name: '曲库歌曲' })).toBeTruthy()
    view.rerender(page([]))
    expect(screen.getByRole('heading', { name: '从一首想练的歌开始' })).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('article')).toBeNull()
    expect(screen.queryByRole('navigation')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '导入歌曲' }))
    expect(handlers.onImport).toHaveBeenCalledOnce()
    expect(handlers.onRecentPage).not.toHaveBeenCalled()
  })
  it('expands by default from 570px and follows resizes until the user chooses a preference', () => {
    const height = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(570)
    render(<LibraryPage songs={fixtureSongs} loading={false} query="" filter="all" layout="list" {...callbacks()} />)
    const records = screen.getByRole('article', { name: '最近练习唱片' })
    expect(screen.getByRole('button', { name: '收起最近练习' }).getAttribute('aria-controls')).toBe(records.id)
    height.mockReturnValue(569)
    fireEvent(window, new Event('resize'))
    expect(screen.queryByRole('article')).toBeNull()
    expect(screen.getByRole('button', { name: '展开最近练习' }).getAttribute('aria-expanded')).toBe('false')
    expect(localStorage.getItem('bandbuddy.library.recentExpanded')).toBeNull()
  })
  it('collapses recent practice on short viewports while retaining an explicit expansion across resizes', () => {
    const height = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(500)
    render(<LibraryPage songs={fixtureSongs} loading={false} query="" filter="all" layout="list" {...callbacks()} />)
    expect(screen.queryAllByRole('article')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '展开最近练习' }))
    const records = within(screen.getByRole('article', { name: '最近练习唱片' }))
    expect(records.getAllByRole('button', { name: /^(打开|切换到) / })).toHaveLength(3)
    height.mockReturnValue(900)
    fireEvent(window, new Event('resize'))
    height.mockReturnValue(500)
    fireEvent(window, new Event('resize'))
    expect(screen.getByRole('button', { name: '收起最近练习' }).getAttribute('aria-expanded')).toBe('true')
    expect(localStorage.getItem('bandbuddy.library.recentExpanded')).toBe('true')
  })
  it('bounds mounted rows to the scroll viewport, then keeps every row available during keyboard traversal', () => {
    vi.useFakeTimers()
    const songs = Array.from({ length: 50 }, (_, index) => ({ ...fixtureSongs[0]!, id: `song-${index}`, title: `曲目 ${index}` }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = this.closest<HTMLElement>('.library-page')
      const top = this.classList.contains('song-table') ? 100 - (scroller?.scrollTop ?? 0) : 0
      const height = this.classList.contains('song-row') ? 56 : this.classList.contains('song-table-head') ? 37 : 500
      return { top, bottom: top + height, left: 0, right: 1000, width: 1000, height, x: 0, y: top, toJSON() {} }
    })
    render(<LibraryPage songs={songs} recentSongs={[]} total={5000} loading={false} query="" filter="all" layout="list" {...callbacks()} />)
    expect(screen.getAllByRole('row').length).toBeLessThan(22)
    const scroller = screen.getByRole('main')
    scroller.scrollTop = 1600
    fireEvent.scroll(scroller)
    act(() => vi.advanceTimersByTime(20))
    expect(screen.queryByText('曲目 0')).toBeNull()
    expect(screen.getByRole('table').getAttribute('aria-rowcount')).toBe('5001')
    const play = screen.getAllByRole('button', { name: /^播放 曲目/ })[0]!
    act(() => play.focus())
    expect(screen.getAllByRole('row')).toHaveLength(51)
    act(() => screen.getByRole('textbox').focus())
    expect(screen.getAllByRole('row').length).toBeLessThan(24)
  })
})
