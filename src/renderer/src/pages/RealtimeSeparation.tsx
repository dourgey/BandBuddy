import { useCallback, useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AudioLines, CircleAlert, CircleHelp, Headphones, Play, RefreshCw, Square } from 'lucide-react'
import { DEFAULT_REALTIME_CONFIG, desktopRealtimeConfig, REALTIME_TEST_SECONDS, type RealtimeCapabilities, type RealtimeConfig, type RealtimeState } from '@shared/realtime-separation.js'
import { createRealtimeMix, type RealtimeMixController } from './realtime-mix.js'
import { RealtimeMixer } from './RealtimeMixer.js'
import './realtime-separation.css'

const profiles = [
  { key: 'smooth', name: '流畅', detail: '平衡分轨处理与播放延迟' },
  { key: 'balanced', name: '均衡', detail: '使用低延迟档的处理块，增加播放缓冲，减少显卡繁忙时的断音' },
  { key: 'lowLatency', name: '低延迟', detail: '更快听到输出，需要更高算力' },
  { key: 'buffered', name: '缓冲播放', detail: '开始前预缓冲，适合跟听或练习' }
] as const
const initial: RealtimeState = { phase: 'idle', config: DEFAULT_REALTIME_CONFIG, testStatus: 'untested', message: '正在读取设备与运行状态…', progress: 0, metrics: null, lastTest: null }

interface RealtimePageProps {
  recording: boolean
  runtimeReady?: boolean
  onToast(message: string): void
  background?: boolean
}

export default function RealtimeSeparation({ recording, runtimeReady, onToast, background = false }: RealtimePageProps): React.JSX.Element {
  const api = window.bandbuddy.realtimeSeparation
  const [state, setState] = useState<RealtimeState>(initial)
  const [caps, setCaps] = useState<RealtimeCapabilities | null>(null)
  const [pending, setPending] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const probe = useRef(0)
  const [mix, setMix] = useState<RealtimeMixController | null>(null)
  const latest = useRef(initial)
  const eventVersion = useRef(0)
  const session = useRef<object | null>(null)
  const active = !['idle', 'failed'].includes(state.phase)
  const locked = active || pending || refreshing || !mix
  const config = desktopRealtimeConfig(state.config)

  const refresh = useCallback(() => {
    const id = ++probe.current
    setRefreshing(true)
    void api.capabilities().then(value => {
      if (probe.current === id) setCaps(value)
    }).catch(error => {
      if (probe.current === id) { setCaps(null); onToast(String(error)) }
    }).finally(() => { if (probe.current === id) setRefreshing(false) })
  }, [api, onToast])

  useEffect(() => {
    // A device reconnect can emit multiple notifications, each otherwise
    // starting a Python device probe. Runtime readiness can also change while
    // this page is already open. Neither should recreate the mixer session.
    let timer = window.setTimeout(refresh, 0)
    const devicesChanged = (): void => {
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, 180)
    }
    navigator.mediaDevices?.addEventListener('devicechange', devicesChanged)
    return () => {
      probe.current++
      window.clearTimeout(timer)
      navigator.mediaDevices?.removeEventListener('devicechange', devicesChanged)
    }
  }, [refresh, runtimeReady])

  useEffect(() => {
    const owner = {}
    session.current = owner
    let controller: RealtimeMixController | undefined
    const accept = (value: RealtimeState): void => {
      latest.current = value
      setState(value)
      if (value.config.model === 'sprime-v2' && value.phase === 'warming') {
        setCaps(current => current?.sprime && !current.sprime.weights
          ? { ...current, sprime: { ...current.sprime, weights: true } } : current)
      }
      if (!controller) {
        const { channels, master } = value.config
        controller = createRealtimeMix(api, { channels, master, original: false }, onToast)
        setMix(controller)
      }
    }
    const version = eventVersion.current
    const unsubscribe = api.onChanged(value => {
      if (session.current !== owner) return
      eventVersion.current++
      accept(value)
    })
    void api.state().then(value => {
      if (session.current === owner && eventVersion.current === version) accept(value)
    }).catch(error => { if (session.current === owner) onToast(String(error)) })
    return () => {
      session.current = null
      unsubscribe()
      controller?.dispose()
      void api.stop().catch(() => {})
    }
  }, [api, onToast])

  const act = async (operation: () => Promise<RealtimeState>): Promise<void> => {
    setPending(true)
    const owner = session.current
    const version = eventVersion.current
    try {
      const value = await operation()
      if (session.current === owner && eventVersion.current === version) {
        latest.current = value
        setState(value)
      }
    } catch (error) {
      if (session.current === owner) onToast(error instanceof Error ? error.message : String(error))
    } finally {
      if (session.current === owner) setPending(false)
    }
  }
  const configure = (patch: Partial<RealtimeConfig>): void => {
    if (!mix) return
    mix.flush()
    const { channels, master } = mix.get()
    void act(() => api.configure(desktopRealtimeConfig({ ...latest.current.config, channels, master, ...patch })))
  }
  const inputs = caps?.devices.filter(d => d.input) ?? []
  const outputs = caps?.devices.filter(d => d.output && d.id !== config.source) ?? []
  const canOpen = !!caps?.ready && !caps.error && !recording && !locked
    && inputs.some(d => d.id === config.source) && outputs.some(d => d.id === config.output)
  const canSeparate = canOpen && caps?.sprime?.engine
  const monitoring = state.phase === 'monitoring'
  const live = state.phase === 'running' || state.phase === 'testing' || monitoring
  const last = state.lastTest
  const metrics = state.metrics ?? (last && last.config.model === config.model && last.config.rate === config.rate &&
    last.config.profile === config.profile && last.config.backend === config.backend &&
    last.config.source === config.source && last.config.output === config.output ? last.metrics : null)
  const problem = recording ? '录音进行中' : state.phase === 'failed' ? state.message
    : caps?.error || (caps?.ready && !caps.sprime?.engine ? '缺少实时分轨组件，请检查应用安装' : '')
  const status = {
    idle: refreshing ? '检测设备中' : state.testStatus === 'passed' ? '测试通过'
      : state.testStatus === 'notRecommended' ? '负载偏高' : '',
    waiting: /下载|校验|连接/.test(state.message) ? state.message.replace(/S′ v2 /g, '') : '准备中',
    starting: '启动中', warming: '预热中', testing: '测试中', running: '播放中',
    monitoring: '试听中', stopping: '停止中', failed: ''
  }[state.phase]
  return <main className="page realtime-page" hidden={background} data-active={active}>
    <div className="realtime-heading">
      <h1><AudioLines size={24} />实时分轨</h1>
      <div className="realtime-status" data-phase={state.phase} data-warning={!!problem || state.testStatus === 'notRecommended'}>
        {problem ? <span role="alert"><CircleAlert size={15} />{problem}</span> : status && <span role="status">{status}</span>}
        {state.phase === 'testing' && state.metrics && <><progress aria-label="性能测试进度" max={1} value={state.progress} />
          <span>剩余 {Math.ceil((1 - state.progress) * REALTIME_TEST_SECONDS)} 秒</span></>}
        {state.phase === 'running' && state.metrics?.currentLatencyMs !== undefined && <span className="realtime-delay">{state.metrics.currentLatencyMs.toFixed(0)} ms</span>}
      </div>
    </div>
    <section className="realtime-panel realtime-setup" aria-label="音频来源与输出">
      <div className="realtime-fields">
        <label>音频来源<select aria-label="音频来源" disabled={locked} value={config.source} onChange={e => configure({ source: e.target.value, output: e.target.value === config.output ? '' : config.output })}><option value="">选择系统音频或虚拟设备</option>{inputs.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label>输出设备<select aria-label="输出设备" disabled={locked} value={config.output} onChange={e => configure({ output: e.target.value })}><option value="">选择耳机或扬声器</option>{outputs.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <button className="realtime-refresh" aria-label="刷新设备" title="刷新设备" aria-busy={refreshing} disabled={active || pending || refreshing} onClick={refresh}><RefreshCw size={16} /></button>
      </div>
      <div className="realtime-toolbar">
        <div className="realtime-profiles" role="group" aria-label="性能档位">
          {profiles.map(({ key, name, detail }) =>
            <button key={key} title={detail} aria-pressed={config.profile === key} disabled={locked}
              onClick={() => configure({ profile: key })}>{name}</button>)}
        </div>
        <div className="realtime-actions">
          {!active && <>
            <button disabled={!canOpen} onClick={() => { mix?.flush(); void act(() => api.monitor()) }}><Headphones size={15} />试听来源</button>
            <button onClick={() => void api.openSetup(caps?.platform === 'darwin' ? 'macDriver' : 'driver').catch(error => onToast(String(error)))}>获取虚拟音频设备</button>
            <button disabled={!canSeparate} onClick={() => { mix?.flush(); void act(() => api.test()) }}>运行性能测试</button>
            <Dialog.Root>
              <Dialog.Trigger asChild><button className="realtime-explain" aria-label="性能测试说明"><CircleHelp size={15} />说明</button></Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay className="dialog-overlay" data-dialog-open="true" />
                <Dialog.Content className="dialog-content realtime-explanation">
                  <Dialog.Title>性能测试说明</Dialog.Title>
                  <Dialog.Description>测试会播放沙沙声。请先调低音量，暂停其他播放。预热完成后测量 {REALTIME_TEST_SECONDS} 秒。</Dialog.Description>
                  <p>测试可跳过。负载偏高时仍会继续播放，可能出现短暂断音或跳帧。</p>
                  <Dialog.Close asChild><button className="primary-button">知道了</button></Dialog.Close>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          </>}
          {active ? <button className="is-stop" disabled={state.phase === 'stopping'} onClick={() => { mix?.flush(); void act(() => api.stop()) }}>
            <Square size={14} fill="currentColor" />{monitoring ? '停止试听' : state.phase === 'running' || state.phase === 'stopping' ? '停止' : '取消'}
          </button> : <button className="is-primary" disabled={!canSeparate} onClick={() => { mix?.flush(); void act(() => api.start()) }}><Play size={15} fill="currentColor" />开始实时分轨</button>}
        </div>
      </div>
    </section>
    {mix && <RealtimeMixer mix={mix} live={live} monitoring={monitoring} sixStem={false} levels={state.metrics?.levels} />}
    {metrics && <dl className="realtime-metrics" aria-label={live ? '运行性能' : '性能测试'}>
      <div><dt>处理 P99</dt><dd>{metrics.p99Ms.toFixed(1)} ms</dd></div>
      <div><dt>最长耗时</dt><dd>{metrics.maxMs.toFixed(1)} ms</dd></div>
      <div><dt>峰值延迟</dt><dd>{metrics.latencyMs.toFixed(0)} ms</dd></div>
      <div><dt>欠载／丢包</dt><dd>{metrics.underruns} / {metrics.inputDrops + metrics.overflows}</dd></div>
    </dl>}
  </main>
}
