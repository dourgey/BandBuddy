import { memo, useEffect, useState } from 'react'
import { ChevronRight, Headphones, X } from 'lucide-react'
import { requiresBrowserOutputHandoff, type MonitorMode } from '@shared/arsenal.js'
import { setMonitor, startArsenal, useArsenal, workspaceCommand } from '../arsenal/workspace-store.js'
import './realtime-arsenal-monitor.css'

interface Props {
  recording: boolean
  onOpen(): void
  outputName?: string
  outputEndpointId?: string
}

const modes = { off: '关闭', dry: '干声', wet: '效果' } as const
const normalize = (name: string) => name.normalize('NFKC').toLowerCase().trim()

export const RealtimeArsenalMonitor = memo(function RealtimeArsenalMonitor({ recording, onOpen, outputName, outputEndpointId }: Props) {
  const available = !!window.bandbuddy?.arsenal
  const ready = useArsenal(s => s.ready)
  const busy = useArsenal(s => s.busy)
  const name = useArsenal(s => s.draft.name)
  const monitor = useArsenal(s => s.monitor)
  const saving = useArsenal(s => s.workspace.quick.recording)
  const looping = useArsenal(s => s.workspace.quick.looping)
  const error = useArsenal(s => s.error)
  const [pending, setPending] = useState(false)

  // The global workspace owns the monitor. Mounting, navigating and unmounting
  // this panel must never change the user's input device or monitoring mode.
  useEffect(() => { if (available && !ready) void startArsenal() }, [available, ready])
  if (!available) return null
  const track = monitor.active && !!monitor.trackId
  const mode = monitor.active ? monitor.mode : 'off'
  const tuner = monitor.active && monitor.tunerActive
  const quickRecording = monitor.active && saving
  const quickLoop = monitor.active && looping
  const locked = !ready || busy || pending || recording || track
  const status = track ? '录音轨监听中' : recording ? '录音中' : !ready ? '未就绪' : busy ? '切换中'
    : tuner ? '调音静音' : quickRecording ? '正在快录' : quickLoop ? 'DI 循环中'
    : mode === 'wet' ? '效果监听中' : mode === 'dry' ? '干声监听中' : '监听已关闭'
  const issue = error || monitor.error
  const exclusive = monitor.active && monitor.backend && requiresBrowserOutputHandoff(monitor.backend)
  const different = monitor.active && monitor.outputName && (outputEndpointId && monitor.outputEndpointId
    ? normalize(outputEndpointId) !== normalize(monitor.outputEndpointId)
    : outputName && normalize(monitor.outputName) !== normalize(outputName))

  async function finish(action: 'stopRecord' | 'stopLoop' | 'tuner'): Promise<void> {
    if (locked) return
    setPending(true)
    useArsenal.setState({ error: '' })
    try {
      await workspaceCommand(action === 'tuner' ? { action, enabled: false } : { action })
    } catch (e) {
      useArsenal.setState({ error: e instanceof Error ? e.message : String(e) })
    } finally { setPending(false) }
  }

  return <section className="rt-arsenal" aria-label="军火库监听">
    <div className="rt-arsenal-row">
      <strong><Headphones size={16} />军火库监听</strong>
      <div className="rt-arsenal-modes" role="group" aria-label="监听模式">
        {(Object.keys(modes) as MonitorMode[]).map(key => <button type="button" key={key}
          aria-label={modes[key] + '监听'} aria-pressed={mode === key}
          disabled={locked || quickRecording || (tuner && key !== 'off')}
          onClick={() => { if (key !== mode) void setMonitor(key) }}>{modes[key]}</button>)}
      </div>
      <span className="rt-arsenal-state" data-active={monitor.active && !tuner} aria-live="polite">{status}</span>
      {!track && <span className="rt-arsenal-tone" title={name}>音色 · {name}</span>}
      {!track && tuner && <button type="button" disabled={locked} onClick={() => void finish('tuner')}>退出调音</button>}
      {!track && quickRecording && <button type="button" disabled={locked} onClick={() => void finish('stopRecord')}>停止并保存快录</button>}
      {!track && quickLoop && <button type="button" disabled={locked} onClick={() => void finish('stopLoop')}>停止 DI 循环</button>}
      <button type="button" className="rt-arsenal-open" onClick={onOpen}>进入军火库<ChevronRight size={14} /></button>
    </div>
    {issue && <div className="rt-arsenal-alert" role="alert">
      <span>{issue}</span>
      {error && <button type="button" aria-label="关闭军火库提示" onClick={() => useArsenal.setState({ error: '' })}><X size={14} /></button>}
    </div>}
    {exclusive && <p className="rt-arsenal-note">独占驱动可能占用输出设备。若听不到分轨，请在军火库切换到 WASAPI 共享模式。</p>}
    {different && <p className="rt-arsenal-note">监听输出为「{monitor.outputName}」。要在同一副耳机中听到两路声音，请为分轨和监听选择同一输出设备。</p>}
  </section>
})
