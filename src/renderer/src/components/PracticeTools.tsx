import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { AudioLines, Bookmark, Headphones, Mic2, Undo2, VolumeX, X } from 'lucide-react'
import { isStemVisible, STEM_META, type ListenMode, type MixLevels, type PracticeSegment, type PracticeState, type SeparationVersion, type SongDetail, type StemType } from '@shared/domain.js'
import { activeRecordingTracks, mixSelection } from '@shared/practice-mix.js'
import { SelectMenu } from './SelectMenu.js'
import { availableVoices, shortcutMix, type MixAction } from '../practice-shortcuts.js'
import { activeLoopRange, MIN_LOOP_DURATION_MS } from '@shared/playback.js'
import { nearestBeat, restoreSegment } from '@shared/practice-training.js'
import { usePedal } from './use-pedal.js'
import './practice-tools.css'

const LoopLibrary = lazy(() => import('./LoopLibrary.js'))

interface Props {
  song: SongDetail
  practice: PracticeState
  selectedStem: StemType
  locked: boolean
  onSelected(stem: StemType): void
  onPatch(patch: Partial<PracticeState>): void
  onRecordingTrack(id: string, patch: MixLevels): void
  onRestart(): void
}

export function PracticeTools({ song, practice, selectedStem, locked, onSelected, onPatch, onRecordingTrack, onRestart }: Props) {
  const [open, setOpen] = useState(false)
  const voices = availableVoices(song, practice)
  const selected = voices.find(item => item.value === selectedStem)
  const recordings = activeRecordingTracks(song)
  const audible = practice.tracks.filter(t => voices.some(item => item.value === t.stemType))
  const focused = audible.find(t => t.stemType === selectedStem)
  const all = [...audible, ...recordings]
  const mix = mixSelection(all)
  const listening = (!practice.listen || practice.listen === 'mix') && !!practice.mixBeforeShortcut && mix.solo && !!focused && mix.audible(focused) && all.filter(mix.audible).length === 1
  const backing = (!practice.listen || practice.listen === 'mix') && !!practice.mixBeforeShortcut && !mix.solo && !!focused?.muted && audible.every(t => t === focused || mix.audible(t))
  const run = (action: MixAction) => {
    if (locked) return
    const changes = shortcutMix(song, practice, selectedStem, action)
    if (!changes) return
    onPatch(changes.practice)
    for (const { id, patch } of changes.recordings) onRecordingTrack(id, patch)
  }
  return <div className="practice-tools" role="group" aria-label="快捷练习">
    <div className="quick-mix">
      <SelectMenu ariaLabel="选择练习声部" value={selectedStem} disabled={locked || !voices.length} options={voices} onChange={onSelected} />
      <button disabled={locked || !selected} title={listening ? '还原之前的混音' : `只听${selected?.label ?? '当前声部'}`} aria-pressed={listening}
        onClick={() => run(listening ? 'undo' : 'listen')}><Headphones />只听</button>
      <button disabled={locked || !selected || voices.length < 2} title={backing ? '还原之前的混音' : `去掉${selected?.label ?? '当前声部'}，跟着其他声部练`}
        aria-pressed={backing}
        onClick={() => run(backing ? 'undo' : 'backing')}><VolumeX />去掉跟练</button>
      <button disabled={locked || !voices.length} title="恢复全部源音轨到 0 dB，暂时静音自己的录音" onClick={() => run('source')}>听原曲</button>
      {!!recordings.length && <button disabled={locked} title="只听各录音轨选中的录音" onClick={() => run('recording')}><Mic2 />听录音</button>}
      <button disabled={locked || !practice.mixBeforeShortcut} aria-label="还原快捷操作前的混音" title="恢复第一次快捷操作前的音量、静音与独奏" onClick={() => run('undo')}><Undo2 /></button>
    </div>
    <button className="outline-button loop-library-button" disabled={locked} onClick={() => setOpen(true)} aria-haspopup="dialog">
      <Bookmark />练习片段{practice.savedLoops?.length ? ` · ${practice.savedLoops.length}` : ''}
    </button>
    {open && !locked && <Suspense fallback={<span role="status">正在打开…</span>}>
      <LoopLibrary durationMs={song.durationMs} practice={practice} onPatch={onPatch} onRestart={onRestart} onClose={() => setOpen(false)} />
    </Suspense>}
  </div>
}

const modes: Record<ListenMode, string> = { mix: '原混音', solo: '只听', guide: '跟练 −9 dB', backing: '伴奏' }
const pages = ['片段', '分轨版本', '录音对比', '脚踏'] as const
const time = (ms: number) => Math.floor(ms / 60000) + '∶' + (ms % 60000 / 1000).toFixed(2).padStart(5, '0')
type TrainerProps = {
  song: SongDetail
  practice: PracticeState
  selectedStem: StemType
  locked: boolean
  onPatch(patch: Partial<PracticeState>): void
  onSeek(ms: number): void
  onTogglePlayback(): void
  onSelectTake(track: string, id: string | null): void
}

export function PracticeTrainer({ song, practice: p, selectedStem, locked, onPatch, onSeek, onTogglePlayback, onSelectTake }: TrainerProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<typeof pages[number]>('片段')
  const [message, setMessage] = useState('')
  const [versions, setVersions] = useState<SeparationVersion[]>([])
  const [removed, setRemoved] = useState<PracticeSegment | null>(null)
  const [quality, setQuality] = useState<'fast' | 'high'>('high')
  const [busy, setBusy] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const loop = activeLoopRange(p), segments = p.segments ?? []
  const active = segments.find(s => s.id === p.selectedSegmentId)
  const [name, setName] = useState(active?.name ?? '')
  const [note, setNote] = useState(active?.note ?? '')
  useEffect(() => {
    setName(active?.name ?? ''); setNote(active?.note ?? '')
  }, [active?.id])
  const available = song.stems.filter(s => song.sourceFormat === 'existing-stems' || isStemVisible(s.type, p.guitarSplitEnabled, p.vocalSplitEnabled))
  const target = available.find(s => s.type === selectedStem) ?? available[0]
  const label = (type: StemType) => p.tracks.find(t => t.stemType === type)?.name || song.stems.find(s => s.type === type)?.name || STEM_META[type].label
  const jump = (segment?: PracticeSegment) => {
    if (!segment || locked) return
    if (Math.min(song.durationMs, segment.endMs) - segment.startMs < MIN_LOOP_DURATION_MS) { setMessage('这个片段超出当前版本长度'); return }
    const patch = restoreSegment(song, segment)
    onPatch(patch)
    onSeek(segment.startMs)
    setName(segment.name); setNote(segment.note)
    setMessage(patch.listen !== segment.listen ? '这个版本缺少目标声部，已恢复原混音' : '')
  }
  const save = (replace: boolean) => {
    if (!loop || !target || locked) return
    if (!replace && segments.length >= 128) { setMessage('每首歌曲最多保存 128 段'); return }
    const segment: PracticeSegment = {
      ...loop, id: replace && active ? active.id : crypto.randomUUID(),
      name: name.trim() || '片段 ' + (segments.length + 1), note, stem: target.type,
      playbackRate: p.playbackRate, pitchSemitones: p.pitchSemitones, listen: p.listen ?? 'mix',
      guitarSplitEnabled: p.guitarSplitEnabled, vocalSplitEnabled: p.vocalSplitEnabled
    }
    onPatch({ segments: replace ? segments.map(s => s.id === segment.id ? segment : s) : [...segments, segment], selectedSegmentId: segment.id })
    setName(segment.name); setMessage('已保存 ' + segment.name)
  }
  const nudge = (edge: 'startMs' | 'endMs', step: number) => {
    if (!loop) return
    const next = { ...loop, [edge]: Math.max(0, Math.min(song.durationMs, loop[edge] + step)) }
    if (next.endMs - next.startMs < MIN_LOOP_DURATION_MS) return
    onPatch({ loopStartMs: next.startMs, loopEndMs: next.endMs })
    if (edge === 'startMs') onSeek(next.startMs)
  }
  const snap = (bar: boolean) => {
    if (!loop) return
    const startMs = nearestBeat(loop.startMs, p, song.beatGrid, bar)
    const endMs = Math.min(song.durationMs, nearestBeat(loop.endMs, p, song.beatGrid, bar))
    if (endMs - startMs < MIN_LOOP_DURATION_MS) { setMessage('选区太短，请先扩大范围'); return }
    onPatch({ loopStartMs: startMs, loopEndMs: endMs })
    onSeek(startMs)
    setMessage('已调整当前选区，保存后才会更新片段')
  }
  const stepSegment = (direction: -1 | 1) => {
    if (!segments.length) return
    const index = active ? segments.indexOf(active) : direction > 0 ? -1 : 0
    jump(segments[(index + direction + segments.length) % segments.length])
  }
  const pedal = usePedal(locked || busy, {
    播放暂停: onTogglePlayback, 回到起点: () => onSeek(loop?.startMs ?? 0),
    上一段: () => stepSegment(-1), 下一段: () => stepSegment(1),
    切换伴奏: () => onPatch({ listen: p.listen === 'backing' ? 'mix' : 'backing', selectedStem: target?.type })
  })
  useEffect(() => {
    if (!open) { if (pedal.learning) pedal.learn(null); return }
    const close = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) }
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', key, true)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key, true) }
  }, [open])
  useEffect(() => {
    if (!open || page !== '分轨版本') return
    let alive = true
    const read = () => { void window.bandbuddy.library.versions(song.id).then(v => { if (alive) setVersions(v) }, () => { if (alive) setMessage('读取版本失败') }) }
    read()
    const stop = window.bandbuddy.library.onChanged(read)
    return () => { alive = false; stop() }
  }, [open, page, song.id])
  const act = async (task: () => Promise<unknown>, result: string) => {
    if (locked || busy) return
    setBusy(true); setMessage('')
    try { await task(); setVersions(await window.bandbuddy.library.versions(song.id)); setMessage(result) }
    catch (error) { setMessage(error instanceof Error ? error.message : '操作失败，请重试') }
    finally { setBusy(false) }
  }
  const grid = song.beatGrid?.bpm === p.metronomeBpm && song.beatGrid.beatOffsetMs === p.metronomeOffsetMs ? song.beatGrid : null
  const trainer = p.trainer
  const groups = song.recordingTracks.map(track => ({ track, takes: song.recordingTakes.filter(t => t.recordingTrackId === track.id && (!loop || (t.startPositionMs < loop.endMs && t.endPositionMs > loop.startMs))) })).filter(g => g.takes.length > 1)
  return <div className="practice-trainer" ref={root}>
    <button className={'outline-button' + (open || (p.listen && p.listen !== 'mix') ? ' active' : '')} aria-expanded={open} title="听法、片段训练、分轨版本、录音对比和脚踏" onClick={() => setOpen(!open)}>
      <AudioLines size={16} /><span>{p.listen && p.listen !== 'mix' ? modes[p.listen] + ' · ' + label(target?.type ?? selectedStem) : active && loop ? active.name : '片段练习'}</span>
    </button>
    {open && <section className="practice-tools-panel" aria-label="练习工具">
      <div className="pt-row pt-tabs">{pages.map(tab => <button key={tab} aria-pressed={page === tab} onClick={() => { pedal.learn(null); setPage(tab); setMessage('') }}>{tab}</button>)}<button aria-label="关闭练习工具" onClick={() => setOpen(false)}><X size={15} /></button></div>
      <fieldset disabled={locked || busy}>
        {page === '片段' && <>
          <div className="pt-row"><select aria-label="目标声部" value={target?.type ?? ''} onChange={e => onPatch({ selectedStem: e.target.value as StemType })}>{available.map(s => <option key={s.type} value={s.type}>{label(s.type)}</option>)}</select>
            {(Object.keys(modes) as ListenMode[]).map(mode => <button key={mode} disabled={!target} aria-pressed={(p.listen ?? 'mix') === mode} onClick={() => onPatch({ selectedStem: target?.type, listen: mode })}>{modes[mode]}</button>)}
          </div>
          <div className="pt-row"><b>{loop ? time(loop.startMs) + ' – ' + time(loop.endMs) : '在波形上拖选一段，或设置 A、B 点'}</b>
            {loop && <><button onClick={() => snap(false)}>吸附到拍</button>{!!grid?.downbeatsMs.length && <button onClick={() => snap(true)}>吸附到小节</button>}</>}
          </div>
          {loop && <div className="pt-row">{(['startMs','endMs'] as const).map(edge => <div key={edge} className="pt-row">
            {edge === 'startMs' ? 'A' : 'B'}{[-10,10].map(step => <button key={step} onClick={() => nudge(edge, step)}>{step > 0 ? '+' : ''}{step} ms</button>)}
          </div>)}
            <button onClick={() => onPatch({ loopStartMs: null, loopEndMs: null, selectedSegmentId: null, loopEnabled: false, listen: 'mix', trainer: null })}>恢复全曲</button>
          </div>}
          {loop && <small>{grid ? '实测拍点 · 置信度 ' + Math.round(grid.confidence * 100) + '%' + (grid.confidence < .65 ? '，建议手动核对' : '') : '按当前节拍器 ' + p.metronomeBpm + ' BPM 吸附'}</small>}
          <div className="pt-row"><input aria-label="片段名称" placeholder="片段名称，如间奏" maxLength={60} value={name} onChange={e => setName(e.target.value)} />
            <button disabled={!loop} onClick={() => save(false)}>存为新片段</button>
            {active && <button disabled={!loop} onClick={() => save(true)}>更新片段</button>}</div>
          <input aria-label="练习备注" placeholder="练习备注或排练提示" maxLength={400} value={note} onChange={e => setNote(e.target.value)} />
          {!!segments.length && <div className="pt-list">{segments.map(s => <div className="pt-row" key={s.id}>
            <button aria-pressed={s === active} title={s.note} onClick={() => jump(s)}>{s.name} · {label(s.stem)} · {Math.round(s.playbackRate * 100)}% <small>{time(s.startMs)} – {time(s.endMs)}</small></button>
            <button aria-label={'移除片段 ' + s.name} onClick={() => {
              setRemoved(s)
              onPatch({ segments: segments.filter(v => v !== s), ...(active === s ? { selectedSegmentId: null } : {}) })
              if (s === active) { setName(''); setNote('') }
            }}><X size={14} /></button></div>)}</div>}
          {removed && segments.length < 128 && <div className="pt-row"><button onClick={() => {
            onPatch({ segments: [...segments, removed] }); setRemoved(null)
          }}>撤销移除 · {removed.name}</button></div>}
          <div className="pt-row"><button disabled={!loop && !trainer} aria-pressed={!!trainer} onClick={() => onPatch({ trainer: trainer ? null : { repeats: 3, step: 5, target: 1 } })}>自动提速</button>
            {trainer && <>每<select aria-label="完整循环次数" value={trainer.repeats} onChange={e => onPatch({ trainer: { ...trainer, repeats: Number(e.target.value) } })}>{[1, 2, 3, 4, 5, 8, 10].map(n => <option key={n}>{n}</option>)}</select>遍
              <select aria-label="每次提速" value={trainer.step} onChange={e => onPatch({ trainer: { ...trainer, step: Number(e.target.value) } })}>{[1, 2, 5, 10].map(n => <option value={n} key={n}>+{n}%</option>)}</select>
              到<select aria-label="目标速度" value={trainer.target} onChange={e => onPatch({ trainer: { ...trainer, target: Number(e.target.value) } })}>{[.6, .7, .8, .9, 1, 1.1, 1.2, 1.5, 2].map(n => <option value={n} key={n}>{Math.round(n * 100)}%</option>)}</select></>}
          </div>
        </>}
        {page === '分轨版本' && <>
          <small>新版本完成后手动切换，保留当前歌曲、位置和推子。切回原版本即可撤销。</small>
          {song.sourceFormat !== 'existing-stems' && <div className="pt-row"><select aria-label="精修质量" value={quality} onChange={e => setQuality(e.target.value as 'fast' | 'high')}><option value="high">高质量</option><option value="fast">快速</option></select>
            {(['vocals', 'guitar'] as const).map(group => <button key={group} disabled={!song.stems.some(s => s.type === group)} onClick={() => void act(() => window.bandbuddy.library.refine(song.id, group, quality), '已排队，可在任务中心查看进度')}>{group === 'vocals' ? '精修人声' : '精修吉他'}</button>)}</div>}
          {versions.map((v, i) => <div className="pt-row" key={v.id}><b title={v.model}>版本 {versions.length - i} · {v.tracks} 轨</b><small>{new Date(v.createdAt).toLocaleString()} · {v.model}</small>
            <button disabled={v.active || v.pending} onClick={() => void act(() => window.bandbuddy.library.selectVersion(song.id, v.id), '已选择版本 ' + (versions.length - i))}>{v.active ? '使用中' : v.pending ? '生成中' : '切换'}</button></div>)}
        </>}
        {page === '录音对比' && <>
          <small>选择同一轨道上与当前范围重叠的录音，沿用该轨的音量和效果。</small>
          {!groups.length && <p>在同一录音轨上再录一遍即可比较。</p>}
          {groups.map(({ track, takes }) => <div className="pt-row" key={track.id}><b>{track.name}</b>{takes.map(take => <button key={take.id} aria-pressed={take.id === track.activeTakeId} onClick={() => onSelectTake(track.id, take.id)}>{take.name} · {take.deviceSnapshot?.segment?.name} {Math.round(take.playbackRate * 100)}%</button>)}</div>)}
        </>}
        {page === '脚踏' && <>
          <small>使用 MIDI 音符或控制器开关。点击操作后踩下脚踏进行绑定。仅在练习室生效。</small>
          <div className="pt-row"><button onClick={pedal.toggle}>{pedal.enabled ? '断开脚踏' : '连接 MIDI'}</button><small>{pedal.status}</small></div>
          {pedal.enabled && pedal.actions.map(key => <div className="pt-row" key={key}><b>{key}</b><button onClick={() => pedal.learn(key)}>{pedal.learning === key ? '等待踩下…' : pedal.bindings[key]?.label ?? '绑定'}</button><button onClick={() => pedal.clear(key)}>清除</button></div>)}
        </>}
      </fieldset>
      {message && <small role="status">{message}</small>}
    </section>}
  </div>
}
