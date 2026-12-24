import { createContext, memo, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent } from 'react'
import { AudioLines, Drum, Guitar, Headphones, MicVocal, Piano, RotateCcw, Undo2 } from 'lucide-react'
import { defaultChannels, defaultMaster, DEMUCS_STEMS, REALTIME_STEMS, type MixerStrip, type RealtimeLevels, type RealtimeMix } from '@shared/realtime-separation.js'
import type { RealtimeMixController } from './realtime-mix.js'

type Stem = typeof DEMUCS_STEMS[number]
const tracks = {
  vocals: { name: '人声', icon: MicVocal },
  bass: { name: '贝斯', icon: Guitar },
  drums: { name: '鼓', icon: Drum },
  guitar: { name: '吉他', icon: Guitar },
  piano: { name: '钢琴', icon: Piano },
  other: { name: '其他', icon: AudioLines },
  master: { name: '总输出' }
}
const gain = { key: 'gain', label: '音量', min: -60, max: 6, step: 0.5 } as const
const knobs = [
  { key: 'pan', label: '声像', min: -1, max: 1, step: 0.01 },
  { key: 'low', label: '低频', min: -12, max: 12, step: 0.5 },
  { key: 'mid', label: '中频', min: -12, max: 12, step: 0.5 },
  { key: 'high', label: '高频', min: -12, max: 12, step: 0.5 }
] as const
type Control = typeof gain | typeof knobs[number]
const scale = [6, 0, -12, -24, -36, -48, -60]
const faderScale = <div className="mix-fader-scale" aria-hidden="true">
  {scale.map(mark => <span key={mark} style={{ top: ((6 - mark) / 66 * 100) + '%' }} data-unity={mark === 0}>{mark > 0 ? '+' + mark : mark}</span>)}
</div>
const Levels = createContext<Partial<RealtimeLevels> | null>(null)

// Context updates reach only the meters. A level packet never updates
// the device form, the controlled ranges or the performance-test state.
function MeterFeed({ live, fallback, children }: {
  live: boolean
  fallback?: Partial<RealtimeLevels>
  children: React.ReactNode
}): React.JSX.Element {
  const [peaks, setPeaks] = useState<RealtimeLevels | null>(null)
  useEffect(() => {
    if (!live) { setPeaks(null); return }
    return window.bandbuddy.realtimeSeparation.onLevels(setPeaks)
  }, [live])
  return <Levels.Provider value={live ? peaks ?? fallback ?? null : null}>{children}</Levels.Provider>
}

const PeakMeter = memo(function PeakMeter({ stem }: { stem: Stem | 'left' | 'right' }): React.JSX.Element {
  const peak = useContext(Levels)?.[stem] ?? 0
  const side = stem === 'left' ? 'L' : stem === 'right' ? 'R' : null
  const name = stem === 'left' ? '总输出左声道' : stem === 'right' ? '总输出右声道' : tracks[stem].name
  const db = Math.max(-60, 20 * Math.log10(peak))
  const text = db <= -60 ? '−∞' : db > 0 ? '+' + db.toFixed(1) : side ? db.toFixed(1) : String(Math.round(db))
  const level = Math.min(0, db)
  return <div className="mix-vu" data-over={peak > 1} title={side ? name + '限幅后峰值（dBFS）' : '轨道峰值，红色表示超过 0 dBFS'}>
    <span>{side ?? '峰值'}</span>
    <meter aria-label={name + '电平'} aria-valuetext={text + ' dBFS'} min={-60} max={0} value={level} />
    <span className="mix-vu-track" aria-hidden="true"><span style={{ transform: 'scaleY(' + (-level / 60) + ')' }} /></span>
    <span className="mix-value" aria-hidden="true">{text}{!side && ' dBFS'}</span>
  </div>
})

const LimiterMeter = memo(function LimiterMeter(): React.JSX.Element {
  const db = useContext(Levels)?.reductionDb ?? 0
  const value = db.toFixed(1) + ' dB'
  return <div className="mix-limiter" data-active={db >= .05} title="左右声道同步限幅。若持续衰减，请调低总音量。">
    <div>限幅衰减<span>{value}</span></div>
    <meter aria-label="限幅衰减" aria-valuetext={value} min={0} max={12} value={Math.min(12, db)} />
    <div className="mix-reduction" aria-hidden="true"><span style={{ transform: 'scaleX(' + Math.min(1, db / 12) + ')' }} /></div>
    <div className="mix-reduction-scale" aria-hidden="true"><span>0</span><span>6</span><span>12 dB</span></div>
  </div>
})

function format(control: Control, value: number): string {
  if (control.key === 'pan') return value === 0 ? '居中' : (value < 0 ? '左 ' : '右 ') + Math.round(Math.abs(value) * 100) + '%'
  return (value > 0 ? '+' : '') + value + ' dB'
}

type ControlProps = { control: Control; stem: Stem | 'master'; value: number; mix: RealtimeMixController }
const MixControl = memo(function MixControl({ control, stem, value, mix }: ControlProps): React.JSX.Element {
  const { key, label, min, max, step } = control
  const fader = key === 'gain'
  const formatted = format(control, value)
  const drag = useRef<{ id: number; x: number; y: number; value: number } | null>(null)
  function change(next: number, immediate = false): void {
    const current = mix.get()
    if (stem === 'master') {
      if (current.master.gain !== next) mix.change({ ...current, master: { ...current.master, gain: next } }, immediate)
      return
    }
    const { channels } = current
    if (channels[stem][key] === next) return
    mix.change({ ...current, channels: { ...channels, [stem]: { ...channels[stem], [key]: next } } }, immediate)
  }
  function begin(event: PointerEvent<HTMLInputElement>): void {
    if (event.button !== 0 || drag.current || (fader && !event.shiftKey)) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, value }
  }
  function move(event: PointerEvent<HTMLInputElement>): void {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    const pixels = start.y - event.clientY + (fader ? 0 : event.clientX - start.x)
    const distance = fader || event.shiftKey ? 560 : 140
    start.value = Math.max(min, Math.min(max, start.value + pixels / distance * (max - min)))
    start.x = event.clientX
    start.y = event.clientY
    change(Number((Math.round(start.value / step) * step).toFixed(2)))
  }
  const input = <input type="range" aria-label={tracks[stem].name + label} aria-valuetext={formatted}
    aria-orientation={fader ? 'vertical' : 'horizontal'} min={min} max={max} step={step} value={value}
    onChange={event => change(event.target.valueAsNumber)} onPointerDown={begin} onPointerMove={move}
    onLostPointerCapture={() => { drag.current = null; mix.flush() }} onDoubleClick={() => change(0, true)}
    onKeyDown={event => { if (event.key === '0') { event.preventDefault(); change(0, true) } }} />
  return <label className={fader ? 'mix-fader' : 'mix-knob'} title={label + ' · 双击或按 0 归零，按住 Shift 拖动微调'}>
    <span>{label}</span>
    {fader ? input : <span className="mix-knob-face" style={{ '--knob-angle': (value / max * 135) + 'deg' } as CSSProperties}>{input}</span>}
    <span className="mix-value" aria-hidden="true">{fader ? formatted : formatted.replace(' ', '')}</span>
  </label>
})

function isNeutral(strip: MixerStrip): boolean {
  return !strip.mute && !strip.solo && !strip.gain && !strip.pan && !strip.low && !strip.mid && !strip.high
}

const Strip = memo(function Strip({ stem, strip, excluded, mix, reset }: {
  stem: Stem
  strip: MixerStrip
  excluded: boolean
  mix: RealtimeMixController
  reset: (stem: Stem) => void
}): React.JSX.Element {
  const { name, icon: Icon } = tracks[stem]
  const blocked = excluded || strip.mute
  return <fieldset aria-label={name} data-blocked={blocked} style={{ '--mix-color': 'var(--stem-' + stem + ')' } as CSSProperties}>
    <div className="mix-track-name">
      <Icon size={18} /><strong>{name}</strong>
      <span className="mix-track-status">{strip.mute ? '已静音' : excluded ? '未独奏' : strip.solo ? '独奏中' : ''}</span>
      <button aria-label={'重置' + name + '轨'} title={'重置' + name + '轨'} disabled={isNeutral(strip)} onClick={() => reset(stem)}><RotateCcw size={15} /></button>
    </div>
    <div className="mix-switches">{(['mute', 'solo'] as const).map(key => {
      const label = key === 'mute' ? '静音' : '独奏'
      return <button key={key} data-action={key} aria-label={name + label} aria-pressed={strip[key]} onClick={() => {
        const current = mix.get()
        const { channels } = current
        mix.change({ ...current, channels: { ...channels, [stem]: { ...channels[stem], [key]: !channels[stem][key] } } }, true)
      }}>{label}</button>
    })}</div>
    <div className="mix-fader-bank">
      <MixControl control={gain} stem={stem} value={strip.gain} mix={mix} />
      {faderScale}
      <PeakMeter stem={stem} />
    </div>
    <div className="mix-knob-bank">{knobs.map(control => <MixControl key={control.key} control={control} stem={stem} value={strip[control.key]} mix={mix} />)}</div>
  </fieldset>
})

const Master = memo(function Master({ mix, master, original, canCompare, reset }: {
  mix: RealtimeMixController
  master: RealtimeMix['master']
  original: boolean
  canCompare: boolean
  reset: (stem: 'master') => void
}): React.JSX.Element {
  return <fieldset className="mix-master" aria-label="总输出" data-blocked={master.mute}>
    <div className="mix-track-name">
      <Headphones size={18} /><strong>总输出</strong>
      <span className="mix-track-status">{master.mute ? '已静音' : original ? '原声' : '混音'}</span>
      <button aria-label="重置总输出" title="重置总输出" disabled={!master.gain && !master.mute} onClick={() => reset('master')}><RotateCcw size={15} /></button>
    </div>
    <div className="mix-switches">
      <button data-action="mute" aria-label="总输出静音" aria-pressed={master.mute} onClick={() => {
        const current = mix.get()
        mix.change({ ...current, master: { ...current.master, mute: !current.master.mute } }, true)
      }}>静音</button>
      <button disabled={!canCompare} aria-pressed={original} title={canCompare ? '在同一播放位置对比采集原声与当前混音' : '运行性能测试或开始分轨后可对比原声'}
        onClick={() => {
          const current = mix.get()
          mix.change({ ...current, original: !current.original }, true)
        }}>{!original ? '对比原声' : canCompare ? '返回混音' : '试听中'}</button>
    </div>
    <div className="mix-fader-bank">
      <MixControl control={gain} stem="master" value={master.gain} mix={mix} />
      {faderScale}
      <div className="mix-stereo"><PeakMeter stem="left" /><PeakMeter stem="right" /></div>
    </div>
    <LimiterMeter />
  </fieldset>
})

interface MixerProps {
  mix: RealtimeMixController
  live: boolean
  monitoring: boolean
  sixStem: boolean
}

const MixerControls = memo(function MixerControls({ mix, live, monitoring, sixStem }: MixerProps): React.JSX.Element {
  const stems = sixStem ? DEMUCS_STEMS : REALTIME_STEMS
  const current = useSyncExternalStore(mix.subscribe, mix.get)
  const { channels, master } = current
  const original = monitoring || current.original
  const [undo, setUndo] = useState<{ before: RealtimeMix; after: RealtimeMix } | null>(null)
  useEffect(() => {
    if (!live && mix.get().original) mix.change({ ...mix.get(), original: false }, true)
  }, [live, mix])
  const reset = useCallback((stem?: Stem | 'master') => {
    const before = mix.get()
    // Preserve guitar and piano while they are hidden on a four-stem model.
    const next = { ...before.channels }
    if (stem !== 'master') {
      for (const name of stem ? [stem] : stems) next[name] = defaultChannels[name]
    }
    const after = { ...before, channels: next, master: !stem || stem === 'master' ? defaultMaster : before.master }
    setUndo({ before, after })
    mix.change(after, true)
  }, [mix, stems])
  const solo = stems.some(stem => channels[stem].solo)
  const silent = stems.every(stem => channels[stem].mute || (solo && !channels[stem].solo))
  function clearSolo(): void {
    const next = { ...channels }
    for (const stem of stems) if (next[stem].solo) next[stem] = { ...next[stem], solo: false }
    mix.change({ ...current, channels: next }, true)
  }
  return <section className="realtime-panel realtime-mixer" aria-labelledby="realtime-stems" onPointerUp={mix.flush} onKeyUp={mix.flush}>
    <div className="realtime-section-head">
      <h2 id="realtime-stems">{sixStem ? '六轨' : '四轨'}调音台</h2>
      {master.mute ? <span className="mix-silent" role="status">总输出已静音</span>
        : monitoring ? <span className="mix-comparing" role="status">来源试听中</span>
        : original ? <span className="mix-comparing" role="status">原声对比中</span>
        : silent ? <span className="mix-silent" role="status">{solo ? '独奏轨均已静音' : '所有轨道已静音'}</span>
        : null}
      <div className="mix-actions">
        <button disabled={!solo} onClick={clearSolo}>清除独奏</button>
        {undo?.after === current && <button onClick={() => { mix.change(undo.before, true); setUndo(null) }}><Undo2 size={14} />撤销重置</button>}
        <button disabled={!master.gain && !master.mute && stems.every(stem => isNeutral(channels[stem]))} onClick={() => reset()}><RotateCcw size={14} />重置全部</button>
      </div>
    </div>
    <div className="mix-strips" data-original={original} data-stems={stems.length}>{stems.map(stem =>
      <Strip key={stem} stem={stem} strip={channels[stem]} excluded={solo && !channels[stem].solo} mix={mix} reset={reset} />
    )}
      <Master mix={mix} master={master} original={original} canCompare={live && !monitoring} reset={reset} />
    </div>
  </section>
})

export const RealtimeMixer = memo(function RealtimeMixer({ levels, ...props }: MixerProps & { levels?: Partial<RealtimeLevels> }): React.JSX.Element {
  return <MeterFeed live={props.live} fallback={levels}><MixerControls key={props.sixStem ? 6 : 4} {...props} /></MeterFeed>
})
