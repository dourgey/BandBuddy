import * as Dialog from '@radix-ui/react-dialog'
import { Play, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { PLAYBACK_RATE_MAX, PLAYBACK_RATE_MIN, type PracticeState, type SavedLoop } from '@shared/domain.js'
import { activeLoopRange, MIN_LOOP_DURATION_MS } from '@shared/playback.js'
import { usePlayerStore } from '../player-store.js'
import { formatTime } from '../utils.js'

const stamp = (ms: number) => formatTime(Math.round(ms)) + (Math.round(ms) % 1000 ? '.' + String(Math.round(ms) % 1000).padStart(3, '0').replace(/0+$/, '') : '')

export function readTime(text: string) {
  const match = /^(?:(\d+):)?(\d+)(?:[.,](\d{1,3}))?$/.exec(text.trim())
  if (!match || (match[1] && Number(match[2]) >= 60)) return NaN
  return (Number(match[1] || '0') * 60 + Number(match[2])) * 1000 + Number((match[3] || '').padEnd(3, '0'))
}

interface Props {
  durationMs: number
  practice: PracticeState
  onPatch(patch: Partial<PracticeState>): void
  onRestart(): void
  onClose(): void
}
export default function LoopLibrary({ durationMs, practice, onPatch, onRestart, onClose }: Props) {
  const loops = practice.savedLoops ?? []
  const active = activeLoopRange(practice)
  const [start, setStart] = useState(() => stamp(Math.min(practice.loopStartMs ?? usePlayerStore.getState().currentMs, Math.max(0, durationMs - MIN_LOOP_DURATION_MS))))
  const [end, setEnd] = useState(() => stamp(active?.endMs ?? Math.min(durationMs, readTime(start) + 8000)))
  const [name, setName] = useState('')
  const [speed, setSpeed] = useState(String(practice.playbackRate))
  const [removing, setRemoving] = useState<string>()
  const startMs = readTime(start), endMs = readTime(end), playbackRate = Number(speed)
  const error = !Number.isFinite(startMs + endMs) ? '请输入分秒（如 1:30）或秒数（如 90）。'
    : endMs > durationMs ? `结束时间不能超过曲长 ${stamp(durationMs)}。`
    : endMs - startMs < MIN_LOOP_DURATION_MS ? '结束时间需要比开始时间至少晚 0.1 秒。'
    : !(playbackRate >= PLAYBACK_RATE_MIN && playbackRate <= PLAYBACK_RATE_MAX) ? '速度请填 0.2 到 4 之间的数字。' : ''
  const draft = { startMs, endMs, playbackRate }
  const startLoop = (loop: Pick<SavedLoop, 'startMs' | 'endMs' | 'playbackRate'>) => {
    onPatch({ loopStartMs: loop.startMs, loopEndMs: loop.endMs, loopEnabled: true, playbackRate: loop.playbackRate })
    onClose()
    onRestart()
  }
  const save = () => {
    if (error) return
    const next = { ...draft, id: crypto.randomUUID(), name: name.trim() || `片段 ${stamp(startMs)}` }
    onPatch({ savedLoops: [next, ...loops] })
    setName('')
  }
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose() }}><Dialog.Portal>
    <Dialog.Overlay className="dialog-overlay" data-dialog-open="true" />
    <Dialog.Content className="dialog-content loop-library" data-dialog-open="true">
      <Dialog.Title>练习片段</Dialog.Title>
      <Dialog.Close aria-label="关闭练习片段" className="dialog-close"><X /></Dialog.Close>
      <Dialog.Description>{active ? '已填入当前 A–B 循环。' : '从当前起点选取约 8 秒。'}可修改起止时间和速度，保存到这首歌。</Dialog.Description>
      <form onSubmit={event => { event.preventDefault(); save() }}>
        <label>片段名称<input maxLength={60} value={name} placeholder="例如 副歌第一句" onChange={e => setName(e.target.value)} /></label>
        <label>开始<input value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>结束<input value={end} onChange={e => setEnd(e.target.value)} /></label>
        <label>速度（倍）<input type="number" min={PLAYBACK_RATE_MIN} max={PLAYBACK_RATE_MAX} step="any" value={speed} onChange={e => setSpeed(e.target.value)} /></label>
        {error && <p role="alert">{error}</p>}
        <div className="loop-actions">
          <button type="button" className="quiet-button" onClick={() => setSpeed('0.75')}>慢练 0.75×</button>
          <button className="outline-button" type="button" disabled={!!error} onClick={() => startLoop(draft)}><Play size={15} />循环播放</button>
          <button className="primary-button" disabled={!!error}>保存片段</button>
        </div>
      </form>
      {!!loops.length && <section><h3>本曲片段 · {loops.length}</h3>
        {loops.map(loop => <div key={loop.id} className="loop-entry">
          <button disabled={loop.endMs > durationMs} onClick={() => startLoop(loop)} aria-label={`播放片段 ${loop.name}`}>
            <Play size={15}/><strong title={loop.name}>{loop.name}</strong>
            <small>{stamp(loop.startMs)} – {stamp(loop.endMs)}　{loop.playbackRate}×{loop.endMs > durationMs && ' · 超出曲长'}</small>
          </button>
          {removing === loop.id ? <>
            <button onClick={() => setRemoving(undefined)}>取消</button>
            <button className="remove-loop" onClick={() => {
              onPatch({ savedLoops: loops.filter(item => item.id !== loop.id) })
              setRemoving(undefined)
            }}>确认删除</button>
          </> : <button aria-label={`删除片段 ${loop.name}`} onClick={() => setRemoving(loop.id)}><Trash2 size={15}/></button>}
        </div>)}
      </section>}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>
}
