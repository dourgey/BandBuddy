import { useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, ClipboardList, MoreHorizontal, Play } from 'lucide-react'
import type { SongSummary } from '@shared/domain.js'
import { formatTime, statusLabel } from '../utils.js'
import { Vinyl } from '../components/Vinyl.js'

const labels = ['#865978', '#38556f', '#624146', '#487c78', '#d27b53', '#a9b396', '#d6aa62']
export function recordStyle(id: string): React.CSSProperties {
  const seed = Array.from(id).reduce((hash, ch) => (hash * 31 + ch.charCodeAt(0)) >>> 0, 0)
  const color = seed % labels.length
  return { '--record-color': labels[color], '--record-ink': color >= 4 ? '#241812' : '#fff9ed' } as React.CSSProperties
}

interface Props {
  id: string
  songs: SongSummary[]
  total: number
  offset: number
  onChange?(index: number): void
  onOpen(song: SongSummary): void
  onPlay(song: SongSummary): void
  onMenu(song: SongSummary): void
}

export function RecentRecords({ id, songs, total, offset, onChange, onOpen, onPlay, onMenu }: Props): React.JSX.Element {
  const [selected, setSelected] = useState<string>()
  const [turn, setTurn] = useState(0)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const swiped = useRef(false)
  const paged = !!onChange && total > songs.length
  const count = paged ? total : songs.length
  const focus = paged ? 0 : Math.max(0, songs.findIndex(song => song.id === selected))
  const current = songs[focus]!
  const artist = current.artist || '未知艺术家'
  const ready = current.status === 'ready'
  const phase = current.phase || statusLabel(current.status)
  const index = paged ? offset : focus
  const step = (direction: number): void => {
    if (count < 2) return
    const target = (index + direction + count) % count
    setTurn(value => value + direction)
    if (paged) onChange(target)
    else setSelected(songs[target]!.id)
  }
  return <article id={id} className="recent-records" aria-label="最近练习唱片" aria-roledescription="轮播"
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      event.stopPropagation()
      step(event.key === 'ArrowLeft' ? -1 : 1)
    }}>
    <div className="record-stage" data-count={songs.length}
      onPointerDown={event => {
        if (event.button !== 0) return
        swiped.current = false
        drag.current = { x: event.clientX, y: event.clientY }
      }}
      onPointerLeave={() => { drag.current = null }}
      onPointerCancel={() => { drag.current = null }}
      onPointerUp={event => {
        if (!drag.current) return
        const dx = event.clientX - drag.current.x, dy = event.clientY - drag.current.y
        drag.current = null
        if (Math.abs(dx) < 32 || Math.abs(dy) >= Math.abs(dx)) return
        swiped.current = true
        step(dx < 0 ? 1 : -1)
      }}>
      {songs.map((song, i) => {
        const position = (i - focus + songs.length) % songs.length
        const side = position === 0 ? 0 : position === 1 ? 1 : -1
        return <button type="button" key={song.id} data-side={side} className="record-disc"
          style={{ ...recordStyle(song.id), '--spin': (-turn * 360) + 'deg' } as React.CSSProperties}
          aria-label={(side ? '切换到 ' : '打开 ') + song.title}
          aria-current={!side ? 'true' : undefined}
          onClick={event => {
            if (event.detail && swiped.current) { swiped.current = false; return }
            if (side) step(side)
            else onOpen(song)
          }}>
          <Vinyl size="large" artworkUrl={song.artworkUrl} showFallbackText={false} />
          {!song.artworkUrl && <span className="record-print" aria-hidden="true">
            <b>{song.title}</b><i /><small>{song.artist || 'BandBuddy'}</small>
          </span>}
        </button>
      })}
    </div>
    <div className="record-info" key={current.id} aria-live="polite">
      <h3 className="card-metadata" title={current.title}><button onClick={() => onOpen(current)}>{current.title}</button></h3>
      <div className="card-metadata" title={artist}>{artist}</div>
      <time>{current.resumeLabel ?? formatTime(current.durationMs)}</time>
      <div className="record-actions">
        {ready ? <button className="primary-button" onClick={() => onPlay(current)}><Play size={17} fill="currentColor" />{current.lastPracticedAt ? '继续练习' : '开始练习'}</button>
          : <button className="primary-button" onClick={() => onOpen(current)}><ClipboardList size={16} /><span className="card-metadata" title={phase}>{statusLabel(current.status)}{current.status === 'processing' && ' ' + Math.round(current.progress * 100) + '%'} · 查看任务</span></button>}
        <button className="record-more" aria-label="歌曲菜单" onClick={() => onMenu(current)}><MoreHorizontal size={23} /></button>
      </div>
    </div>
    {count > 1 && <div className="record-pager">
      <button aria-label="上一张唱片" onClick={() => step(-1)}><ChevronLeft size={19} /></button>
      <span>{String(index + 1).padStart(2, '0')} / {String(count).padStart(2, '0')}</span>
      <button aria-label="下一张唱片" onClick={() => step(1)}><ChevronRight size={19} /></button>
    </div>}
  </article>
}
