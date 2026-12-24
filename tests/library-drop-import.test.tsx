// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LibraryPage } from '../src/renderer/src/pages/LibraryPage.js'
import { ImportDialog } from '../src/renderer/src/components/Dialogs.js'
import { fixtureSongs } from '../src/renderer/src/fixtures.js'
import { installFixtureBridge } from '../src/renderer/src/mock-bridge.js'

beforeEach(() => {
  Object.defineProperty(window, 'bandbuddy', { configurable: true, writable: true, value: undefined })
  installFixtureBridge()
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

function Library({ empty = false }: { empty?: boolean }) {
  const [files, setFiles] = useState<File[]>()
  const [open, setOpen] = useState(false)
  return <>
    <LibraryPage songs={empty ? [] : fixtureSongs} loading={false} query="" filter="all" layout="list"
      onQuery={vi.fn()} onFilter={vi.fn()} onLayout={vi.fn()} onImport={() => setOpen(true)}
      onDropFiles={dropped => { setFiles(dropped); setOpen(true) }}
      onOpen={vi.fn()} onPlay={vi.fn()} onFavorite={vi.fn()} onMenu={vi.fn()} />
    {open && <ImportDialog open droppedFiles={files} onOpenChange={next => { setOpen(next); if (!next) setFiles(undefined) }}
      onImported={vi.fn()} onOpenDuplicate={vi.fn()} onNeedsRuntime={vi.fn()} />}
  </>
}

const drop = (names: string[]) => fireEvent.drop(screen.getByRole('main'), {
  dataTransfer: { types: ['Files'], files: names.map(name => new File(['track'], name)) }
})
const submit = () => screen.getByRole('button', { name: '导入并处理' }) as HTMLButtonElement
const title = () => screen.getByLabelText('歌曲标题') as HTMLInputElement

it('prefills a dropped video, preserves edits and checks for duplicates only after confirmation', async () => {
  const nativePath = 'C:/音乐/片段.01.MP4'
  vi.spyOn(window.bandbuddy.library, 'getPathForFile').mockReturnValue(nativePath)
  const save = vi.spyOn(window.bandbuddy.library, 'importSource').mockResolvedValue({
    duplicate: fixtureSongs[0]!, songId: null, jobId: null
  })
  render(<Library />)
  const library = screen.getByRole('main')
  const dataTransfer = { types: ['Files'], files: [], dropEffect: 'none' }
  expect(fireEvent.dragOver(library, { dataTransfer })).toBe(false)
  expect(dataTransfer.dropEffect).toBe('copy')
  expect(screen.getByText(/松开后确认导入/)).toBeTruthy()
  drop(['片段.01.MP4'])
  expect(screen.queryByText(/松开后确认导入/)).toBeNull()
  expect(title().value).toBe('片段.01')
  expect(save).not.toHaveBeenCalled()
  fireEvent.change(title(), { target: { value: '我的副歌' } })
  fireEvent.click(submit())
  await screen.findByRole('button', { name: '打开已有' })
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filePath: nativePath, title: '我的副歌', forceDuplicate: false }))
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  fireEvent.click(screen.getByRole('button', { name: '导入歌曲' }))
  expect(title().value).toBe('')
  expect(submit().disabled).toBe(true)
})

it.each([
  [['a.mp3', 'b.wav'], '请每次拖入一个音频或视频文件'],
  [['a.pdf'], '不支持此文件格式'],
  [['a.wav'], '无法读取文件路径']
] as const)('rejects invalid drops in an empty library and allows a fresh selection', async (names, hint) => {
  const choose = vi.spyOn(window.bandbuddy.library, 'chooseSource').mockResolvedValue({
    name: '练习.wav', path: 'C:/音乐/练习.wav', inferredTitle: '练习'
  })
  const save = vi.spyOn(window.bandbuddy.library, 'importSource')
  render(<Library empty />)
  drop([...names])
  expect(screen.getByRole('alert').textContent).toContain(hint)
  expect(submit().disabled).toBe(true)
  fireEvent.click(screen.getByText('选择音频或视频文件'))
  await screen.findByText('练习.wav')
  expect(choose).toHaveBeenCalledOnce()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(submit().disabled).toBe(false)
  expect(save).not.toHaveBeenCalled()
})

it('leaves text and application drags alone', () => {
  render(<Library />)
  const search = screen.getByLabelText('搜索歌曲或艺术家')
  const dataTransfer = { types: ['text/plain'], files: [] }
  expect(fireEvent.dragOver(search, { dataTransfer })).toBe(true)
  expect(fireEvent.drop(search, { dataTransfer })).toBe(true)
  expect(screen.queryByRole('dialog')).toBeNull()
})
