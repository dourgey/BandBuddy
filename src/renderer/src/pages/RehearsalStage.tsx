import { ArrowLeft, ListMusic, Mic2 } from 'lucide-react'
import { useMemo } from 'react'
import type { RehearsalTimeline, RehearsalTimelinePosition } from '@shared/rehearsal.js'
import { formatTime } from '../utils.js'
import './rehearsal-stage.css'

interface Props {
  name: string
  position: RehearsalTimelinePosition
  timeline: RehearsalTimeline
  playing: boolean
  recording: boolean
  paused: boolean
  onExit(): void
}

const countdown = (ms: number) => formatTime(Math.ceil(Math.max(0, ms) / 1000) * 1000)

export function RehearsalStage({ name, timeline, position: { segment, globalMs }, playing, recording, paused, onExit }: Props) {
  const songs = useMemo(() => timeline.segments.filter(item => item.kind === 'song'), [timeline])
  const currentIndex = useMemo(() => songs.findIndex(item => item.itemId === segment?.itemId), [songs, segment])
  const next = useMemo(() => segment?.kind === 'transition'
    ? songs.find(item => item.startMs >= segment.endMs) : songs[currentIndex + 1], [currentIndex, songs, segment])
  const gap = segment?.kind === 'transition'
  const counting = segment?.kind === 'countIn'
  const finished = globalMs >= timeline.totalDurationMs
  const label = gap ? '衔接倒计时' : counting ? '预备拍' : `第 ${currentIndex + 1} 首 / 共 ${songs.length} 首`
  const status = recording ? paused ? '录音暂停' : '正在录音' : playing ? '播放中' : finished ? '已结束' : globalMs === 0 ? '准备开始' : '已暂停'
  return <section className="rehearsal-stage" aria-label="演出视图">
    <header>
      <button className="outline-button" onClick={onExit} title="返回编排（Esc）"><ArrowLeft size={17} />返回编排</button>
      <strong title={name}>{name}</strong>
      <span className={recording ? 'stage-recording' : ''}>{recording && <Mic2 size={16} />}{status}</span>
    </header>
    {timeline.unavailableItemIds.length || !segment ? <p role="alert">编排中有不可用的曲目，请返回编排检查。</p> : <>
      <div className="stage-current">
        <div>
          <p>{label}</p>
          <h1 title={gap ? '空白衔接' : segment.title}>{gap ? '空白衔接' : segment.title}</h1>
          {!gap && <p>{[segment.artist, `${segment.playbackRate.toFixed(2)}×`, segment.pitchSemitones ? `${segment.pitchSemitones > 0 ? '+' : ''}${segment.pitchSemitones} 半音` : '原调',
            segment.metronomeEnabled ? `${Math.round(segment.metronomeBpm * segment.playbackRate)} BPM` : null].filter(Boolean).join('　·　')}</p>}
        </div>
        <div className="stage-time">
          <p>{gap || counting ? '距离进入下一段' : '本曲剩余'}</p>
          <strong>{countdown(segment.endMs - globalMs)}</strong>
          <p>整场剩余　{countdown(timeline.totalDurationMs - globalMs)}</p>
        </div>
      </div>
      <div className="stage-next">
        <span><ListMusic size={21} />下一首</span>
        <strong title={next?.title}>{next?.title ?? '没有后续曲目'}</strong>
        {next && <span>{countdown(next.endMs - next.startMs)}</span>}
      </div>
    </>}
  </section>
}
