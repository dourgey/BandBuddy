import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  CircleAlert,
  ClipboardList,
  X,
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  Clock3,
  Grid2X2,
  Heart,
  List,
  MoreHorizontal,
  Music2,
  Play,
  Plus,
  Search,
  Upload
} from 'lucide-react'
import { STEM_META, type SongSummary } from '@shared/domain.js'
import { formatDate, formatTime, statusLabel } from '../utils.js'
import { Vinyl } from '../components/Vinyl.js'
import { RecentRecords, recordStyle } from './RecentRecords.js'

const filters = { all: '全部歌曲', favorite: '已收藏', processing: '处理中', recent: '最近练习' } as const

export function LibraryPage({
  songs,
  loading,
  query,
  filter,
  layout,
  onQuery,
  onFilter,
  onLayout,
  onImport,
  onDropFiles,
  onOpen,
  onPlay,
  onFavorite,
  onMenu,
  recentSongs, recentTotal, recentOffset = 0, onRecentPage,
  total, offset = 0, pageSize = 50, onPage, error, onRetry
}: {
  recentSongs?: SongSummary[]
  recentTotal?: number
  recentOffset?: number
  onRecentPage?(offset: number): void
  total?: number
  offset?: number
  pageSize?: number
  onPage?(offset: number): void
  error?: string
  onRetry?(): void
  songs: SongSummary[]
  loading: boolean
  query: string
  filter: 'all' | 'favorite' | 'processing' | 'recent'
  layout: 'list' | 'grid'
  onQuery(value: string): void
  onFilter(value: 'all' | 'favorite' | 'processing' | 'recent'): void
  onLayout(value: 'list' | 'grid'): void
  onImport(): void
  onDropFiles?(files: File[]): void
  onOpen(song: SongSummary): void
  onPlay(song: SongSummary): void
  onFavorite(song: SongSummary): void
  onMenu(song: SongSummary): void
}): React.JSX.Element {
  const recent = recentSongs ?? songs.slice(0, 3)
  const empty = !error && !loading && !query && filter === 'all' && songs.length === 0 && !recent.length
  const resultTotal = total ?? songs.length
  const [search, setSearch] = useState(query)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [composing, setComposing] = useState(false)
  const [shortViewport, setShortViewport] = useState(() => window.innerHeight < 570)
  const [recentPreference, setRecentPreference] = useState<boolean | null>(() => {
    try { const saved = localStorage.getItem('bandbuddy.library.recentExpanded'); return saved === 'true' ? true : saved === 'false' ? false : null } catch { return null }
  })
  const recentExpanded = recentPreference ?? !shortViewport
  const recentId = useId()
  const page = useRef<HTMLElement>(null)
  const onQueryRef = useRef(onQuery)
  onQueryRef.current = onQuery
  useEffect(() => {
    const resize = (): void => setShortViewport(window.innerHeight < 570)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useEffect(() => { if (page.current) page.current.scrollTop = 0 }, [offset, query, filter])
  useEffect(() => { setSearch(query) }, [query])
  useEffect(() => {
    if (composing || search === query) return
    const timer = window.setTimeout(() => onQueryRef.current(search), 150)
    return () => window.clearTimeout(timer)
  }, [search, query, composing])
  const clearSearch = (): void => { setSearch(''); onQueryRef.current('') }
  // Only handle native file drops. Text drags and internal sorting gestures
  // must keep their own browser behavior, including over the search field.
  const acceptsFiles = (event: React.DragEvent): boolean => Boolean(onDropFiles &&
    (event.dataTransfer.types?.includes('Files') || event.dataTransfer.files?.length))
  return <main ref={page} className={`page library-page${draggingFiles ? ' receiving-files' : ''}`}
    onDragOver={event => {
      if (!acceptsFiles(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      if (!draggingFiles) setDraggingFiles(true)
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDraggingFiles(false)
    }}
    onDrop={event => {
      setDraggingFiles(false)
      if (!acceptsFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      onDropFiles?.(Array.from(event.dataTransfer.files))
    }}>
    {draggingFiles && <div className="library-drop-hint" role="status"><Upload size={22} />松开后确认导入一个音频或视频文件</div>}
    <section className="library-hero">
      <div><h1>曲库</h1></div>
      {!empty && <div className="library-tools">
        <div className="search-box"><Search size={20} /><input maxLength={200} onKeyDown={event => { if (event.key === 'Escape' && !composing && !event.nativeEvent.isComposing) clearSearch() }} aria-label="搜索歌曲或艺术家" value={search} onChange={(event) => setSearch(event.target.value)} onCompositionStart={() => setComposing(true)} onCompositionEnd={(event) => { setSearch(event.currentTarget.value); setComposing(false) }} placeholder="搜索歌曲、艺术家…" />{search && <button aria-label="清空歌曲搜索" onClick={clearSearch}><X size={16} /></button>}</div>
        <button className="primary-button" onClick={onImport}><Upload size={18} />导入歌曲</button>
      </div>}
    </section>

    {empty ? <EmptyLibrary onImport={onImport} /> : <>
    {recent.length > 0 && filter === 'all' && <section className={`recent-section ${recentExpanded ? '' : 'is-collapsed'}`}>
      <h2><button className="recent-toggle" aria-label={(recentExpanded ? '收起' : '展开') + '最近练习'}
        aria-expanded={recentExpanded} aria-controls={recentExpanded ? recentId : undefined} onClick={() => {
          const next = !recentExpanded
          setRecentPreference(next)
          try { localStorage.setItem('bandbuddy.library.recentExpanded', String(next)) } catch { /* Optional preference. */ }
        }}>最近练习{recentExpanded ? <ChevronDown size={17} /> : <ChevronRight size={17} />}</button></h2>
      {recentExpanded && <RecentRecords id={recentId} songs={recent} total={recentTotal ?? recent.length} offset={recentOffset}
        onChange={onRecentPage} onPlay={onPlay} onOpen={onOpen} onMenu={onMenu} />}
      </section>}
      <section className="all-songs">
        <div className="section-heading all-heading">
          <div className="library-filters" role="group" aria-label="筛选歌曲">
            {(Object.keys(filters) as Array<keyof typeof filters>).map(key =>
              <button key={key} aria-pressed={filter === key} onClick={() => onFilter(key)}>
                {filters[key]}{filter === key && !loading && !error && <span aria-hidden="true">{resultTotal}</span>}
              </button>
            )}
          </div>
          <span className="layout-toggle"><button aria-label="网格视图" aria-pressed={layout === 'grid'} className={layout === 'grid' ? 'active' : ''} onClick={() => onLayout('grid')}><Grid2X2 size={17} /></button><button aria-label="列表视图" aria-pressed={layout === 'list'} className={layout === 'list' ? 'active' : ''} onClick={() => onLayout('list')}><List size={18} /></button></span>
        </div>
        {error ? <div className="library-error" role="alert"><p>{error}</p><button className="outline-button" onClick={onRetry}>重试</button></div> : loading ? <LibrarySkeleton /> : songs.length === 0 ? <div className="library-no-results" role="status">
          <p>{query ? '没有找到匹配的歌曲，试试其他关键词或筛选条件。' : filter === 'favorite' ? '点歌曲旁的爱心，就能在这里找到它。' : filter === 'processing' ? '没有正在处理的歌曲。' : '开始练习后，最近练过的歌曲会出现在这里。'}</p>
          <button className="outline-button" onClick={() => { clearSearch(); onFilter('all') }}>查看全部歌曲</button>
        </div> : layout === 'list' ? <SongTable key={`${query}:${filter}:${offset}`} songs={songs} rowOffset={offset} rowCount={resultTotal} layoutRevision={recentExpanded} onOpen={onOpen} onPlay={onPlay} onFavorite={onFavorite} onMenu={onMenu} /> : <div className="song-grid">{songs.map((song) => <SongCard key={song.id} song={song} onOpen={() => onOpen(song)} onPlay={() => onPlay(song)} onMenu={() => onMenu(song)} />)}</div>}
        {resultTotal > pageSize && <footer className="library-results-footer">
          <span role="status">{resultTotal && songs.length ? `${offset + 1}–${Math.min(offset + songs.length, resultTotal)} / ${resultTotal} 首` : '0 首歌曲'}</span>
          <nav className="library-pagination" aria-label="曲库分页">
            <button className="outline-button" aria-label="上一页" disabled={!onPage || offset === 0 || loading} onClick={() => onPage?.(Math.max(0, offset - pageSize))}><ChevronLeft size={16} />上一页</button>
            <span>{Math.floor(offset / pageSize) + 1} / {Math.max(1, Math.ceil(resultTotal / pageSize))}</span>
            <button className="outline-button" aria-label="下一页" disabled={!onPage || offset + pageSize >= resultTotal || loading} onClick={() => onPage?.(offset + pageSize)}>下一页<ChevronRight size={16} /></button>
          </nav>
        </footer>}
      </section>
    </>}
  </main>
}

function SongCard({ song, onOpen, onPlay, onMenu }: { song: SongSummary; onOpen(): void; onPlay(): void; onMenu(): void }): React.JSX.Element {
  const ready = song.status === 'ready'
  const artist = song.artist || '未知艺术家'
  const phase = song.phase || statusLabel(song.status)
  return <article className="song-card" style={recordStyle(song.id)} onDoubleClick={event => { if (!(event.target as Element).closest('button')) onOpen() }}>
    <Vinyl artworkUrl={song.artworkUrl} size="medium" spinning={song.status === 'processing'} showFallbackText={false} />
    <div className="song-card-info">
      <button className="card-more" aria-label="歌曲菜单" onClick={(event) => { event.stopPropagation(); onMenu() }}><MoreHorizontal size={20} /></button>
      <h3 className="card-metadata" title={song.title}><button onClick={onOpen}>{song.title}</button></h3>
      <p><span className="card-metadata" title={artist}>{artist}</span> · <span className="card-metadata" title={song.resumeLabel}>{song.resumeLabel ?? formatTime(song.durationMs)}</span></p>
      {ready ? <button className="continue-button" onClick={onPlay}><Play size={15} fill="currentColor" />{song.lastPracticedAt ? '继续练习' : '开始练习'}</button>
        : <button className="continue-button task-link" onClick={onOpen}>
          <ClipboardList size={15} /><span className="card-metadata" title={phase}>{statusLabel(song.status)}{song.status === 'processing' && ` ${Math.round(song.progress * 100)}%`} · 查看任务</span>
        </button>}
    </div>
  </article>
}

function SongTable({ songs, rowOffset, rowCount, layoutRevision, onOpen, onPlay, onFavorite, onMenu }: { songs: SongSummary[]; rowOffset: number; rowCount: number; layoutRevision: boolean; onOpen(song: SongSummary): void; onPlay(song: SongSummary): void; onFavorite(song: SongSummary): void; onMenu(song: SongSummary): void }): React.JSX.Element {
  const table = useRef<HTMLDivElement>(null)
  const [windowed, setWindowed] = useState({ start: 0, end: Math.min(12, songs.length), rowHeight: 56 })
  const [focused, setFocused] = useState(false)
  useLayoutEffect(() => {
    const element = table.current
    const scroller = element?.closest<HTMLElement>('.library-page')
    if (!element || !scroller) return
    let frame = 0
    const measure = (): void => {
      frame = 0
      const rowHeight = element.querySelector('.song-row')?.getBoundingClientRect().height || 56
      const headerHeight = element.querySelector('.song-table-head')?.getBoundingClientRect().height || 37
      const rowsTop = element.getBoundingClientRect().top + headerHeight
      const top = scroller.getBoundingClientRect().top
      const bottom = top + (scroller.clientHeight || Math.max(200, window.innerHeight - 60))
      const start = Math.max(0, Math.min(songs.length - 1, Math.floor((top - rowsTop) / rowHeight) - 4))
      const end = Math.min(songs.length, Math.max(start + 1, Math.ceil((bottom - rowsTop) / rowHeight) + 4))
      setWindowed(previous => previous.start === start && previous.end === end && previous.rowHeight === rowHeight ? previous : { start, end, rowHeight })
    }
    const schedule = (): void => { if (!frame) frame = window.requestAnimationFrame(measure) }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(scroller)
    observer?.observe(element)
    scroller.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    document.addEventListener('bandbuddy:theme-changed', schedule)
    return () => { if (frame) window.cancelAnimationFrame(frame); observer?.disconnect(); scroller.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule); document.removeEventListener('bandbuddy:theme-changed', schedule) }
  }, [songs.length, layoutRevision, focused])
  // A page is bounded to 50 rows. Keep it intact during keyboard traversal so Tab never skips a song.
  const start = focused ? 0 : windowed.start
  const end = focused ? songs.length : windowed.end
  return <div ref={table} className="song-table" role="table" aria-label="曲库歌曲" aria-rowcount={rowCount + 1} onFocusCapture={() => setFocused(true)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false) }}>
    <div className="song-table-head" role="row" aria-rowindex={1}><span role="columnheader">歌曲</span><span role="columnheader">艺术家</span><span role="columnheader">时长</span><span role="columnheader">分轨</span><span role="columnheader">状态</span><span role="columnheader">最近练习</span><span role="columnheader" aria-label="操作" /></div>
    {start > 0 && <div className="song-window-spacer" aria-hidden="true" style={{ height: start * windowed.rowHeight }} />}
    {songs.slice(start, end).map((song, index) => <div className="song-row" role="row" aria-rowindex={rowOffset + start + index + 2} key={song.id} style={recordStyle(song.id)} onDoubleClick={event => { if (!(event.target as Element).closest('button')) onOpen(song) }}>
      <span role="cell" className="song-cell"><button aria-pressed={song.favorite} className={`heart ${song.favorite ? 'active' : ''}`} onClick={() => onFavorite(song)} aria-label="收藏"><Heart size={13} fill={song.favorite ? 'currentColor' : 'none'} /></button><Vinyl size="tiny" artworkUrl={song.artworkUrl} showFallbackText={false} /><button className="song-title" title={song.title} onClick={() => onOpen(song)}>{song.title}</button></span>
      <span role="cell" title={song.artist || '—'}>{song.artist || '—'}</span><span role="cell">{formatTime(song.durationMs)}</span>
      <span role="cell" title={song.stemTypes.map(stem => song.stemNames?.[stem] || STEM_META[stem].label).join('、')}>{song.stemTypes.length ? `${song.stemTypes.length} 轨` : '—'}</span>
      <span role="cell" className={`status-cell ${song.status}`}>{song.status === 'ready' ? <CheckCircle2 size={16} /> : song.status === 'failed' ? <CircleAlert size={16} /> : <Clock3 size={16} />}{statusLabel(song.status)}{song.status === 'processing' && ` ${Math.round(song.progress * 100)}%`}</span>
      <span role="cell">{formatDate(song.lastPracticedAt)}</span>
      <span role="cell" className="row-actions">{song.status === 'ready' ? <button aria-label={`播放 ${song.title}`} onClick={() => onPlay(song)}><Play size={15} fill="currentColor" /></button> : <button className="task-link" aria-label={`查看任务 ${song.title}`} onClick={() => onOpen(song)}><ClipboardList size={14} />任务</button>}<button aria-label="歌曲菜单" onClick={() => onMenu(song)}><MoreHorizontal size={19} /></button></span>
    </div>)}
    {end < songs.length && <div className="song-window-spacer" aria-hidden="true" style={{ height: (songs.length - end) * windowed.rowHeight }} />}
  </div>
}

function EmptyLibrary({ onImport }: { onImport(): void }): React.JSX.Element {
  return <section className="empty-library">
    <div className="empty-record"><Vinyl size="large" showFallbackText={false} /><span><Music2 size={28} /></span></div>
    <h2>从一首想练的歌开始</h2><p>拖入或选择一首歌曲或视频，自动分离人声和乐器。已有分轨文件也可以直接导入。</p>
    <button className="primary-button" onClick={onImport}><Plus size={19} />导入歌曲</button>
    <small>所有音乐和分轨资源都保存在你的电脑上</small>
  </section>
}

function LibrarySkeleton(): React.JSX.Element {
  return <div className="library-skeleton">{Array.from({ length: 4 }, (_, index) => <div key={index}><i /><span /></div>)}</div>
}
