import { useCallback, useEffect, useRef, useState } from 'react'
import { AudioLines, CheckCircle2, CircleAlert, Headphones, Play, RefreshCw, Square } from 'lucide-react'
import { DEFAULT_REALTIME_CONFIG, REALTIME_TEST_SECONDS, profileLimits, type RealtimeCapabilities, type RealtimeConfig, type RealtimeState } from '@shared/realtime-separation.js'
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

export default function RealtimeSeparation({ recording, runtimeReady, onToast }: { recording: boolean; runtimeReady?: boolean; onToast(message: string): void }): React.JSX.Element {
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
  const config = state.config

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
    void act(() => api.configure({ ...latest.current.config, channels, master, ...patch }))
  }
  const setup = (target: 'routing' | 'driver' | 'permission' | 'macDriver'): void => { void api.openSetup(target).catch(error => onToast(String(error))) }
  const streaming = config.model === 'sprime-v2'
  const limits = profileLimits(config)
  const lastTest = state.lastTest?.config.model === config.model ? state.lastTest : null
  const metrics = state.metrics ?? lastTest?.metrics
  const importSprime = async (): Promise<void> => {
    setPending(true)
    try {
      if (await api.importSprime()) refresh()
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error))
    } finally { setPending(false) }
  }
  const inputs = caps?.devices.filter(d => d.input) ?? []
  const outputs = caps?.devices.filter(d => d.output && d.id !== config.source) ?? []
  const virtualInputs = inputs.filter(d => /virtual|cable|voicemeeter|blackhole|\bUU\b|虚拟|\bVAC\b/i.test(d.name))
  const hasSource = inputs.some(d => d.id === config.source)
  const hasOutput = outputs.some(d => d.id === config.output)
  const canOpen = !!caps?.ready && !caps.error && !recording && hasSource && hasOutput && !locked
  const canSeparate = canOpen && (streaming ? caps.sprime?.engine : caps.baseReady)
  const notRecommended = state.testStatus === 'notRecommended'
  const highLatency = state.phase === 'running' && (state.metrics?.currentLatencyMs ?? 0) > limits.limit
  const monitoring = state.phase === 'monitoring'
  const live = state.phase === 'running' || state.phase === 'testing' || monitoring
  const status = recording ? '录音进行中，请先停止录音再测试或开始实时分轨。'
    : state.phase === 'failed' ? state.message
    : !active && refreshing ? '正在检查音频设备…'
    : !active && !caps?.ready ? '音频设备尚未就绪，仍可调整并保存混音。'
    : !active && caps?.ready && !hasSource ? '请选择音频来源，再选择不同的输出设备。'
    : !active && caps?.ready && !hasOutput ? '请选择耳机或扬声器作为输出设备。' : state.message
  const backend = config.backend === 'cpu' ? 'CPU' : streaming ? (caps?.platform === 'darwin' ? 'Metal' : 'Vulkan')
    : config.backend !== 'auto' ? config.backend.toUpperCase() : caps?.device?.toUpperCase() ?? '检测运行环境'
  return <main className="page realtime-page" data-active={active}>
    <div className="realtime-heading">
      <h1><AudioLines size={24} />实时分轨</h1>
      <div className="realtime-model">
        <label>分轨模型<select aria-label="分轨模型" disabled={locked} value={config.model}
          onChange={e => configure({ model: e.target.value as RealtimeConfig['model'], backend: 'auto',
            profile: config.profile === 'balanced' ? 'smooth' : config.profile })}>
          <option value="base">SubRoFormer Base · 高音质</option>
          <option value="sprime-v2">SubRoFormer S′ v2 · 原生流式</option>
        </select></label>
        <span className="realtime-backend">{monitoring ? '原声试听' : backend} · {config.rate / 1000} kHz</span>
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
          {profiles.map(({ key, name, detail }) => {
            if (!streaming && key === 'balanced') return null
            const { hop, limit } = profileLimits({ model: config.model, profile: key })
            return <button key={key} title={detail + '，每块 ' + hop + ' ms，设备链路延迟上限 ' + limit + ' ms'}
              aria-pressed={config.profile === key} disabled={locked} onClick={() => configure({ profile: key })}>
              <strong>{name}</strong><span>≤ {limit} ms</span>
            </button>
          })}
        </div>
        <div className="realtime-actions">
          {!active && <button disabled={!canOpen} title="直接监听所选来源，检查播放器路由，无需加载分轨模型" onClick={() => { mix?.flush(); void act(() => api.monitor()) }}><Headphones size={15} />试听来源</button>}
          {!active && <button disabled={!canSeparate} onClick={() => { mix?.flush(); void act(() => api.test()) }}>运行性能测试</button>}
          {active ? <button className="is-stop" disabled={state.phase === 'stopping'} onClick={() => { mix?.flush(); void act(() => api.stop()) }}>
            <Square size={14} fill="currentColor" />{monitoring ? '停止试听' : state.phase === 'running' || state.phase === 'stopping' ? '停止' : '取消'}
          </button> : <button className="is-primary" disabled={!canSeparate} onClick={() => { mix?.flush(); void act(() => api.start()) }}><Play size={15} fill="currentColor" />开始实时分轨</button>}
        </div>
      </div>
      <div className="realtime-info">
        <div className="realtime-status" data-phase={state.phase} data-warning={notRecommended || highLatency}>
          {state.testStatus === 'passed' ? <CheckCircle2 size={16} /> : notRecommended || state.phase === 'failed' ? <CircleAlert size={16} /> : <i />}
          <span role="status">{status}</span>
          {state.phase === 'testing' && state.metrics && <><progress aria-label="性能测试进度" max={1} value={state.progress} />
            <span>剩余 {Math.ceil((1 - state.progress) * REALTIME_TEST_SECONDS)} 秒</span></>}
          {state.phase === 'running' && state.metrics?.currentLatencyMs !== undefined && <span className="realtime-delay">当前约 {state.metrics.currentLatencyMs.toFixed(0)} ms</span>}
        </div>
        <div className="realtime-details">
          <details className="realtime-help realtime-advanced"><summary>高级音频设置</summary><div className="realtime-fields">
            <label>采样率<select aria-label="采样率" disabled={locked} value={config.rate} onChange={e => configure({ rate: Number(e.target.value) as 44100 | 48000 })}><option value={48000}>48 kHz</option><option value={44100}>44.1 kHz</option></select></label>
            <label>计算后端<select aria-label="计算后端" disabled={locked} value={config.backend} onChange={e => configure({ backend: e.target.value as RealtimeConfig['backend'] })}>
              <option value="auto">自动选择</option><option value="cpu">CPU</option>
              {streaming ? (caps?.platform === 'win32' ? <option value="vulkan">Vulkan 独显</option> : <option value="metal">Apple Metal</option>)
                : (caps?.platform === 'win32' ? <option value="cuda">NVIDIA CUDA</option> : <option value="mps">Apple MPS</option>)}
            </select></label>
          </div>
            {streaming && caps?.sprime?.engine && caps.sprime.weights && <button disabled={locked} onClick={() => void importSprime()}>重新导入 S′ v2 权重</button>}
          </details>
          {caps?.platform === 'win32' && <details className="realtime-help"><summary>音频路由帮助</summary><p>将播放器输出设为虚拟音频设备，并在这里选择该设备作为来源。选择耳机或扬声器作为输出，关闭虚拟设备的原声直通。</p><button onClick={() => setup('routing')}>打开应用音量与设备设置</button><button onClick={() => setup('driver')}>获取虚拟音频设备</button></details>}
          {caps?.platform === 'darwin' && <details className="realtime-help"><summary>音频路由帮助</summary><p>macOS 14.2 及以上可采集系统音频，需要授予系统音频录制权限。使用虚拟设备时请核对采样率。</p><button onClick={() => setup('permission')}>打开采集权限设置</button><button onClick={() => setup('macDriver')}>获取虚拟音频设备</button></details>}
        </div>
      </div>
      {caps?.error && <p className="realtime-warning" role="alert"><CircleAlert size={16} />{caps.error}</p>}
      {!streaming && caps?.ready && !caps.baseReady && !active && <p className="realtime-note">
        Base 分轨环境尚未就绪，可先试听来源{caps.sprime?.engine ? '或切换到 S′ v2' : ''}。请在设置中检查运行环境。
      </p>}
      {streaming && caps?.ready && !active && (!caps.sprime?.engine
        ? <p className="realtime-warning" role="alert"><CircleAlert size={16} />此版本未安装 S′ v2 原生组件，可切回 Base 或直接试听来源。</p>
        : !caps.sprime.weights && <div className="realtime-note realtime-weights">
          <span>首次开始分轨或测试时会自动下载并校验 S′ v2 权重（约 55.3 MiB）。已有 sprime_v2_f16.gguf 可直接导入。</span>
          <button disabled={locked} onClick={() => void importSprime()}>导入权重</button>
        </div>)}
      {caps?.platform === 'win32' && caps.ready && hasSource && !virtualInputs.some(d => d.id === config.source)
        ? <p className="realtime-warning"><CircleAlert size={16} />此来源可能同时播放原声。若听到两重声音，请将播放器路由到虚拟设备并关闭直通。</p>
        : caps?.platform === 'win32' && caps.ready && virtualInputs.length === 0 && <p className="realtime-note">暂未识别到常见虚拟音频设备。</p>}
    </section>
    {mix && <RealtimeMixer mix={mix} live={live} monitoring={monitoring} levels={state.metrics?.levels} />}
    <section className="realtime-panel" aria-labelledby="realtime-performance"><h2 id="realtime-performance">{state.phase === 'running' ? '运行性能' : '性能测试'}</h2>
      {!active && <p className="realtime-note">性能测试可选。测试前请暂停其他播放。模型预热和来源校验后将测量 {REALTIME_TEST_SECONDS} 秒，期间会听到轻微沙沙声。</p>}
      {metrics && <dl className="realtime-metrics">
        <div><dt>单块处理 P99</dt><dd>{metrics.p99Ms.toFixed(1)} ms</dd></div>
        <div><dt>最长单块耗时</dt><dd>{metrics.maxMs.toFixed(1)} ms</dd></div>
        <div><dt>设备链路峰值延迟</dt><dd>{metrics.latencyMs.toFixed(0)} ms</dd></div>
        <div><dt>欠载／丢包</dt><dd>{metrics.underruns} / {metrics.inputDrops + metrics.overflows}</dd></div>
      </dl>}
      {!state.metrics && lastTest && <p className="realtime-note">本模型上次测试于 {new Date(lastTest.at).toLocaleString()}，当前配置的通过状态以上方提示为准。</p>}
      {highLatency && <p className="realtime-warning">当前延迟超过本档建议值，跟练时声音可能滞后。</p>}
      {state.phase === 'running' && !!metrics?.underruns && <p className="realtime-warning">
        已出现 {metrics.underruns} 次输出欠载{metrics.deviceUnderruns !== undefined && `，其中播放设备欠载 ${metrics.deviceUnderruns} 次`}。播放继续，音频恢复后自动接回。
      </p>}
      {!!metrics?.lateFrames && <p className="realtime-warning">已跳过 {metrics.lateFrames.toLocaleString()} 帧迟到的音频，保持播放进度。</p>}
      {state.phase === 'starting' && config.profile === 'buffered' && <p className="realtime-note">正在预缓冲。请在来源设备上开始播放，分轨输出将在缓冲就绪后开始。</p>}
      <p className="realtime-note">离开页面或音频设备断开时自动停止。</p>
    </section>
  </main>
}
