// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/renderer/src/App.js'
import { ExportDialog } from '../src/renderer/src/components/Dialogs.js'
import { installFixtureBridge } from '../src/renderer/src/mock-bridge.js'
import { usePlayerStore } from '../src/renderer/src/player-store.js'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { readTaskSnapshot } from '../src/renderer/src/task-feed.js'
import type { JobRecord, SongDetail } from '@shared/domain.js'

const engine = vi.hoisted(() => ({
  load: vi.fn(async (_song: SongDetail) => {}), unload: vi.fn(), pause: vi.fn(), destroy: vi.fn(),
  play: vi.fn(async () => true), applyPractice: vi.fn(), onTime: vi.fn(), onEnded: vi.fn(), onError: vi.fn(),
  availableOutputChannelPairs: 1, outputLatencySeconds: 0
}))
vi.mock('../src/renderer/src/audio-engine.js', () => ({ MultiTrackAudioEngine: class { constructor() { return engine } } }))
vi.mock('../src/renderer/src/components/Waveform.js', () => ({ Waveform: () => null }))

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'bandbuddy', { configurable: true, writable: true, value: undefined })
  installFixtureBridge()
})
afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  usePlayerStore.getState().unload()
  vi.restoreAllMocks()
})
async function desktop() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(<QueryClientProvider client={client}><App /></QueryClientProvider>)
  return within(await screen.findByRole('table', { name: '曲库歌曲' }))
}
const button = (name: string) => screen.getByRole('button', { name })

describe('desktop library flows', () => {
  it('keeps progress events that arrived during a single slow task read', async () => {
    const job: JobRecord = { id: 'x', type: 'separate', status: 'queued', songId: null,
      phase: '', progress: 0, errorCode: null, errorMessage: null, createdAt: '', startedAt: null, finishedAt: null }
    const unsubscribe = vi.fn()
    let notify!: (event: JobRecord) => void
    vi.spyOn(window.bandbuddy.tasks, 'onChanged').mockImplementation(handler => { notify = handler; return unsubscribe })
    const list = vi.spyOn(window.bandbuddy.tasks, 'list').mockResolvedValue([job, { ...job, id: 'old-score', type: 'transcribe' }])
    const snapshot = readTaskSnapshot({ activeOnly: true })
    notify({ ...job, id: 'legacy', type: 'transcribe' })
    for (let i = 0; i < 40; i++) notify({ ...job, status: 'separating', progress: i / 40 })
    notify({ ...job, status: 'completed', progress: 1 })
    expect(await snapshot).toEqual([{ ...job, status: 'completed', progress: 1 }])
    expect(list).toHaveBeenCalledOnce()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('offers a retry when the local settings cannot open', async () => {
    vi.spyOn(window.bandbuddy.runtime, 'get').mockRejectedValue(new Error('offline'))
    await desktop()
    fireEvent.click(button('设置'))
    const retry = await screen.findByRole('button', { name: '重新读取' })
    expect(retry).toBeDefined()
    fireEvent.click(button('关闭设置'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reads local songs offline and keeps full queues out of startup', async () => {
    onlineManager.setOnline(false)
    const list = vi.spyOn(window.bandbuddy.library, 'list')
    const queue = vi.spyOn(window.bandbuddy.library, 'listPlaybackSongs')
    const tasks = vi.spyOn(window.bandbuddy.tasks, 'list')
    await desktop()
    expect(tasks).toHaveBeenCalledWith({ activeOnly: true })
    expect(list).not.toHaveBeenCalled()
    expect(queue).not.toHaveBeenCalled()
    fireEvent.click(button('已收藏'))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2))
    fireEvent.click(button('全部歌曲'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '不存在的标题' } })
    fireEvent.click(await screen.findByRole('button', { name: '查看全部歌曲' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(8))
  })

  it('opens the local F1 guide and finds instructions using plain language', async () => {
    onlineManager.setOnline(false)
    await desktop()
    fireEvent.keyDown(window, { key: 'F1' })
    const guide = within(await screen.findByRole('dialog', { name: '使用指南' }))
    expect(guide.queryByRole('button', { name: /练功房|藏经阁/ })).toBeNull()
    expect(guide.getByText('什么时候可以开始练？')).toBeDefined()
    fireEvent.change(guide.getByRole('textbox'), { target: { value: '没声音' } })
    expect(guide.getByText('明明在播放，为什么没有声音？')).toBeDefined()
    fireEvent.change(guide.getByRole('textbox'), { target: { value: 'AB 循环' } })
    expect(guide.getByText('怎样只练最难的两小节？')).toBeDefined()
    fireEvent.change(guide.getByRole('textbox'), { target: { value: '存片段' } })
    expect(guide.getByText('怎么把副歌存起来，下次直接慢练？')).toBeDefined()
    fireEvent.click(button('关闭使用指南'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps failed automatic practice saves visible and retries the exact same song', async () => {
    const save = vi.spyOn(window.bandbuddy.library, 'savePractice').mockRejectedValueOnce(new Error('写入失败')).mockResolvedValue(undefined)
    const table = await desktop()
    fireEvent.click(table.getByRole('button', { name: 'Hotel California' }))
    const retry = await screen.findByRole('button', { name: '重试保存' }, { timeout: 4000 })
    expect(save).toHaveBeenCalledTimes(1)
    fireEvent.click(retry)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0])
    expect(screen.queryByText(/练习设置还没保存/)).toBeNull()
  })

  it('takes processing songs to named tasks and exposes retry errors without touching audio', async () => {
    const song = fixtureSongs[3]!
    const job: JobRecord = { id: 'job', songId: song.id, songTitle: song.title, status: 'separating', type: 'separate',
      phase: '正在处理', progress: .5, errorCode: null, errorMessage: null, createdAt: '', startedAt: null, finishedAt: null }
    const history = vi.spyOn(window.bandbuddy.tasks, 'list').mockImplementation(async options => options?.activeOnly ? [] : [{ ...job, status: 'failed', errorCode: 'CUDA_OOM', errorMessage: 'CUDA_OOM' }])
    vi.spyOn(window.bandbuddy.tasks, 'retry').mockRejectedValue(new Error('任务不存在'))
    await desktop()
    expect(screen.queryByRole('button', { name: '播放 ' + song.title })).toBeNull()
    fireEvent.click(button('查看任务 ' + song.title))
    const drawer = within(await screen.findByRole('dialog', { name: '任务' }))
    expect(await drawer.findByText(song.title)).toBeDefined()
    expect(history).toHaveBeenCalledWith({ limit: 51 })
    fireEvent.click(button('使用 CPU 重试'))
    expect(await drawer.findByRole('alert')).toBeDefined()
    expect(engine.load).not.toHaveBeenCalled()
  })

  it('does not let a slow selection replace the more recent one or trigger playback', async () => {
    let finish!: (song: SongDetail) => void
    const delayed = new Promise<SongDetail>(resolve => { finish = resolve })
    const read = vi.spyOn(window.bandbuddy.library, 'get').mockReturnValueOnce(delayed)
    const table = await desktop()
    fireEvent.click(table.getByRole('button', { name: '播放 光辉岁月' }))
    await waitFor(() => expect(read).toHaveBeenCalledOnce())
    fireEvent.click(table.getByRole('button', { name: 'Hotel California' }))
    await waitFor(() => expect(usePlayerStore.getState().song?.title).toBe('Hotel California'))
    await act(async () => { finish(fixtureDetail(fixtureSongs[0]!)); await delayed })
    expect(engine.load).toHaveBeenCalledOnce()
    expect(engine.load.mock.calls[0]![0].title).toBe('Hotel California')
    expect(engine.play).not.toHaveBeenCalled()
  })

  it('retains a song and its controls on a failed delete', async () => {
    const song = fixtureSongs[0]!
    usePlayerStore.getState().loadSong(fixtureDetail(song))
    const remove = vi.spyOn(window.bandbuddy.library, 'delete').mockRejectedValue(new Error('文件被占用'))
    const table = await desktop()
    fireEvent.click(table.getAllByRole('button', { name: '歌曲菜单' })[0]!)
    const deleteButton = await screen.findByRole('button', { name: /删除歌曲/ })
    expect(screen.queryByRole('button', { name: /转为 MIDI 谱|藏经阁/ })).toBeNull()
    fireEvent.click(deleteButton)
    fireEvent.click(button('确认删除'))
    await waitFor(() => expect(remove).toHaveBeenCalledWith(song.id))
    expect(engine.unload).not.toHaveBeenCalled()
    expect(usePlayerStore.getState().song?.id).toBe(song.id)
  })

  it('keeps export choices across a background refresh and labels a failed submission', async () => {
    const song = fixtureDetail(fixtureSongs[0]!)
    const props = { open: true, onOpenChange: vi.fn(), song, practice: song.practice, onBeforeStart: vi.fn().mockRejectedValue(new Error('失败')) }
    const dialog = render(<ExportDialog {...props} />)
    const checkbox = screen.getAllByRole('checkbox')[0] as HTMLInputElement
    fireEvent.click(checkbox)
    dialog.rerender(<ExportDialog {...props} song={structuredClone(song)} />)
    expect(checkbox.checked).toBe(false)
    fireEvent.click(button('选择位置并导出'))
    expect(await screen.findByRole('alert')).toBeDefined()
    expect(screen.queryByRole('status')).toBeNull()
  })
})
