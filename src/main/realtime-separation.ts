import { RuntimeNetwork } from './runtime-network.js'
import { app, shell } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { DEFAULT_REALTIME_CONFIG, normalizeRealtimeConfig, profileLimits, realtimeConfigSchema, realtimeMixSchema, realtimeMetricsSchema, realtimeLevelsSchema, realtimePassed,
  type RealtimeState, type RealtimeConfig, type RealtimeCapabilities, type RealtimeDevice, type RealtimeLevels } from '@shared/realtime-separation.js'
import type { AppPaths } from './paths.js'
import type { RuntimeManager } from './runtime.js'
import type { BandBuddyDatabase } from './database.js'
import { runProcess, spawnSafe } from './process.js'
import { installSprime, sprimeBytes, sprimeFilename } from './sprime-model.js'
import { prepareRealtimeWeights, realtimeWeights } from './realtime-weights.js'

const readyPrompt = '可直接开始实时分轨，也可以先测试当前配置。'
type SessionMode = 'monitor' | 'test' | 'start'

export class RealtimeSeparationService {
  private snapshot: RealtimeState = { phase: 'idle', config: { ...DEFAULT_REALTIME_CONFIG }, testStatus: 'untested', message: readyPrompt, progress: 0, metrics: null, lastTest: null }
  private assessment: { fingerprint: string; status: 'passed' | 'notRecommended'; message: string } | null = null
  private activeFingerprint: string | null = null
  private child: ChildProcessWithoutNullStreams | null = null
  private controller: AbortController | null = null
  private session: Promise<void> | null = null
  private readonly network = new RuntimeNetwork()
  private topology = ''
  private shuttingDown = false
  private importing = false
  constructor(private paths: AppPaths, private db: BandBuddyDatabase, private runtime: RuntimeManager,
    private changed: (state: RealtimeState) => void, private audioBusy: () => boolean,
    private jobsBusy: () => boolean, private releaseJobs: () => void, private levelsChanged: (levels: RealtimeLevels) => void,
    private checkRoute: (config: RealtimeConfig) => void = () => {},
    private applyPreset: (config: RealtimeConfig) => RealtimeConfig = config => config) {
    db.sqlite.exec('CREATE TABLE IF NOT EXISTS realtime_separation_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)')
    try {
      const row = db.sqlite.prepare('SELECT value FROM realtime_separation_settings WHERE id=1').get() as { value: string } | undefined
      if (row) {
        const value = JSON.parse(row.value)
        this.snapshot.config = normalizeRealtimeConfig(value.config)
        if (value.lastTest?.config) this.snapshot.lastTest = { at: String(value.lastTest.at), config: normalizeRealtimeConfig(value.lastTest.config), metrics: realtimeMetricsSchema.parse(value.lastTest.metrics) }
      }
    } catch { /* Invalid saved configuration returns to the initial setup. */ }
    this.snapshot.config = this.applyPreset(this.snapshot.config)
    runtime.onChange(() => {
      const previous = this.activeFingerprint ?? this.assessment?.fingerprint
      if (previous && previous !== this.fingerprint()) void this.invalidate('计算环境已变化，建议重新测试')
    })
  }
  get active(): boolean { return this.session !== null || this.importing }
  get activeRoute(): Pick<RealtimeConfig, 'source' | 'output'> | null {
    if (!this.session) return null
    const { source, output } = this.snapshot.config
    return { source, output }
  }
  state(): RealtimeState { return structuredClone(this.snapshot) }
  private update(patch: Partial<RealtimeState>): void { this.snapshot = { ...this.snapshot, ...patch }; this.changed(this.state()) }
  private pendingSave: ReturnType<typeof setTimeout> | undefined
  private flushMix(): void { if (this.pendingSave) this.save() }
  private save(): void {
    clearTimeout(this.pendingSave)
    this.pendingSave = undefined
    this.db.sqlite.prepare('INSERT INTO realtime_separation_settings(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
      .run(JSON.stringify({ config: this.snapshot.config, lastTest: this.snapshot.lastTest }))
  }
  private native(): string {
    return path.join(path.dirname(this.paths.audioHostExecutable()), process.platform === 'win32' ? 'bandbuddy-realtime-audio.dll' : 'libbandbuddy-realtime-audio.dylib')
  }
  private script(): string { return path.join(path.dirname(this.runtime.workerScript()), 'realtime_worker.py') }
  private environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4', OPENBLAS_NUM_THREADS: '1' }
    delete env.PYTHONHOME; delete env.PYTHONPATH
    return env
  }
  private backend(): string {
    const { model, backend } = this.snapshot.config
    if (backend !== 'auto') return backend
    if (model === 'sprime-v2') return process.platform === 'darwin' ? 'metal' : 'vulkan'
    return this.runtime.getInfo().selectedDevice
  }
  private streamLibrary(): string {
    return path.join(path.dirname(this.native()), process.platform === 'win32' ? 'bandbuddy-sprime.dll' : 'libbandbuddy-sprime.dylib')
  }
  private streamModel(): string { return path.join(this.db.getSettings().modelRoot, 'subroformer', sprimeFilename) }
  private streamInstalled(): boolean {
    try { return statSync(this.streamModel()).size === sprimeBytes } catch { return false }
  }
  async importSprime(file: string): Promise<boolean> {
    if (this.shuttingDown || this.active) throw new Error('请先停止当前测试或播放')
    this.importing = true
    try {
      await installSprime(file, this.streamModel())
      if (this.snapshot.config.model === 'sprime-v2') {
        this.assessment = null
        this.update({ testStatus: 'untested', phase: 'idle', metrics: null, progress: 0, message: 'S′ v2 权重校验通过，可直接开始实时分轨' })
      }
      return true
    } finally { this.importing = false }
  }
  private fingerprint(): string {
    const { channels: _channels, master: _master, ...config } = this.snapshot.config
    const workerRoot = path.dirname(this.script())
    const modelRoot = this.db.getSettings().modelRoot
    const files = [this.runtime.pythonExecutable(), this.native(), this.script(), path.join(workerRoot, 'realtime_model.py')]
    if (config.model === 'sprime-v2') {
      files.push(path.join(workerRoot, 'realtime_sprime.py'), this.streamLibrary(), this.streamModel())
    } else if (config.model === 'demucs') {
      files.push(path.join(workerRoot, 'realtime_demucs.py'), path.join(modelRoot, 'bandbuddy-stems-v2.0.1', '5c90dfd2-34c22ccb.th'))
    } else {
      files.push(path.join(workerRoot, 'subroformer/model.py'), path.join(workerRoot, 'subroformer/configs/sbroformer_base_4stem_silu.yaml'),
        path.join(modelRoot, 'subroformer', realtimeWeights.base.filename))
    }
    const torchVersion = config.model === 'sprime-v2' ? null : this.runtime.getInfo().torchVersion
    return createHash('sha256').update(JSON.stringify([config, this.backend(), this.topology, torchVersion,
      files.map(file => { try { const s = statSync(file); return [file, s.size, s.mtimeMs] } catch { return [file, 'missing'] } })])).digest('hex')
  }
  async capabilities(preflight = false): Promise<RealtimeCapabilities> {
    const supported = process.platform === 'win32' || process.platform === 'darwin'
    // Device discovery, monitoring and the native S′ engine do not import
    // Torch or use the offline model bundle checked by RuntimeManager.
    const runtime = this.runtime.getInfo()
    const python = this.runtime.pythonExecutable()
    const result: RealtimeCapabilities = { supported, platform: process.platform, ready: false, baseReady: runtime.status === 'ready',
      demucsReady: runtime.status === 'ready', device: runtime.selectedDevice, devices: [],
      sprime: { engine: existsSync(this.streamLibrary()), weights: this.streamInstalled() } }
    if (!supported) return { ...result, error: '当前系统不支持实时音频采集' }
    if (!existsSync(python)) return { ...result, error: '未找到音频工作进程所需的 Python，请在设置中准备分轨运行环境' }
    if (!existsSync(this.script()) || !existsSync(this.native())) return { ...result, error: '缺少实时音频组件，请检查应用安装是否完整' }
    try {
      const probe = await runProcess(python, [this.script(), '--native', this.native(), '--devices'], { env: this.environment(), signal: this.controller?.signal, timeoutMs: 15000, maxOutputChars: 64000 })
      if (probe.code !== 0) throw new Error('音频设备查询失败')
      const event = probe.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)).find(value => value.type === 'devices')
      if (!event || !Array.isArray(event.devices)) throw new Error('音频设备查询没有返回结果')
      result.devices = event.devices as RealtimeDevice[]
      result.ready = true
      const topology = JSON.stringify(result.devices)
      const topologyChanged = this.topology && topology !== this.topology
      this.topology = topology
      if (topologyChanged && !preflight) {
        const { source, output } = this.snapshot.config
        const connected = result.devices.some(d => d.id === source && d.input) && result.devices.some(d => d.id === output && d.output)
        if (!connected) await this.invalidate('所选音频设备已断开，请重新选择来源和输出设备')
        else this.devicesChanged()
      }
      if (this.assessment && this.assessment.fingerprint !== this.fingerprint()) {
        this.assessment = null
        if (!preflight) this.update({ testStatus: 'untested', message: '运行配置已变化，建议重新测试' })
      }
    } catch (error) { result.error = String(error); result.ready = false; await this.invalidate('音频设备不可用，请检查设备连接') }
    return result
  }
  configure(input: unknown): RealtimeState {
    if (this.active) throw new Error('请先停止当前测试或播放')
    const config = this.applyPreset(realtimeConfigSchema.parse(input))
    const previous = this.snapshot.config
    const sameRoute = config.source === previous.source && config.output === previous.output
      && config.rate === previous.rate && config.backend === previous.backend && config.profile === previous.profile && config.model === previous.model
    this.snapshot.config = config
    if (this.assessment && this.assessment.fingerprint !== this.fingerprint()) this.assessment = null
    this.save()
    this.update({ testStatus: this.assessment?.status ?? 'untested', phase: 'idle', metrics: sameRoute ? this.snapshot.metrics : null,
      progress: sameRoute ? this.snapshot.progress : 0, message: this.assessment?.message ?? readyPrompt })
    return this.state()
  }
  // The renderer already has the controls. Acknowledge the command without
  // cloning and serializing device IDs, lastTest and metrics on every drag.
  mix(input: unknown): void {
    const mix = realtimeMixSchema.parse(input)
    this.snapshot.config = { ...this.snapshot.config, channels: mix.channels, master: mix.master }
    this.child?.stdin.write(JSON.stringify({ op: 'mix', ...mix }) + '\n')
    clearTimeout(this.pendingSave)
    this.pendingSave = setTimeout(() => {
      try { this.flushMix() }
      catch { this.update({ message: '调音已生效，设置未能写入磁盘' }) }
    }, 300)
  }
  begin(test: boolean): Promise<RealtimeState> { return this.startSession(test ? 'test' : 'start') }
  monitor(): Promise<RealtimeState> { return this.startSession('monitor') }
  private async startSession(mode: SessionMode): Promise<RealtimeState> {
    if (this.shuttingDown || this.active) throw new Error('实时音频会话已在运行')
    if (this.audioBusy()) throw new Error('请先停止录音或音频设备测试')
    if (!this.snapshot.config.source || !this.snapshot.config.output || this.snapshot.config.source === this.snapshot.config.output) throw new Error('请选择不同的音频来源和输出设备')
    this.checkRoute(this.snapshot.config)
    const controller = new AbortController()
    this.controller = controller
    this.update({ phase: 'waiting', testStatus: 'untested', progress: 0, metrics: null, message: '正在等待后台任务并检查音频设备' })
    this.session = this.execute(mode, controller).catch(error => {
      if (!controller.signal.aborted) {
        this.assessment = null
        this.update({ phase: 'failed', testStatus: 'untested', message: String(error instanceof Error ? error.message : error) })
      }
    }).finally(() => {
      this.child = null; this.controller = null; this.session = null; this.activeFingerprint = null
      if (this.snapshot.phase !== 'failed') this.update({ phase: 'idle', testStatus: this.assessment?.status ?? 'untested' })
      this.releaseJobs()
    })
    return this.state()
  }
  private async execute(mode: SessionMode, controller: AbortController): Promise<void> {
    const test = mode === 'test'
    const monitor = mode === 'monitor'
    const signal = controller.signal
    while (this.jobsBusy()) { signal.throwIfAborted(); await new Promise(resolve => setTimeout(resolve, 100)) }
    signal.throwIfAborted()
    const caps = await this.capabilities(true)
    signal.throwIfAborted()
    if (!caps.ready || caps.error) throw new Error(caps.error ?? '实时分轨组件未就绪')
    const config = this.snapshot.config
    if (!caps.devices.some(d => d.id === config.source && d.input) || !caps.devices.some(d => d.id === config.output && d.output)) throw new Error('所选音频设备已断开')
    if (!monitor && config.model === 'base' && !caps.baseReady) throw new Error('Base 分轨环境尚未就绪，请在设置中检查运行环境或切换到 S′ v2')
    if (!monitor && config.model === 'demucs' && !caps.demucsReady) throw new Error('Demucs 六轨分轨环境尚未就绪，请在设置中准备分轨运行环境')
    if (!monitor && config.model === 'sprime-v2' && !caps.sprime?.engine) throw new Error('缺少实时分轨组件，请检查应用安装')
    if (!monitor && config.model !== 'demucs') {
      const { modelRoot, network } = this.db.getSettings()
      await prepareRealtimeWeights(config.model, modelRoot, this.network, network, signal, message => this.update({ message }))
      signal.throwIfAborted()
      if (this.db.getSettings().modelRoot !== modelRoot) throw new Error('模型目录已变化，请重试')
    }
    // The monitor may have been opened while waiting for jobs or weights.
    if (this.audioBusy()) throw new Error('录音或设备测试正在使用音频设备')
    this.checkRoute(config)
    const fingerprint = this.fingerprint()
    if (this.assessment?.fingerprint !== fingerprint) this.assessment = null
    this.activeFingerprint = fingerprint
    const args = [this.script(), '--native', this.native(),
      ...(monitor ? ['--monitor'] : ['--model-root', this.db.getSettings().modelRoot, '--device', this.backend()]),
      '--config', JSON.stringify({ ...this.snapshot.config, excludePids: app.getAppMetrics().map(metric => metric.pid) }), ...(test ? ['--test'] : [])]
    this.update(monitor ? { phase: 'waiting', message: '正在打开原声试听' } : { phase: 'warming', message: '正在加载分轨模型' })
    const child = spawnSafe(this.runtime.pythonExecutable(), args, { signal, env: this.environment() })
    this.child = child
    child.stdin.on('error', () => {})
    let stderr = '', failure: string | null = null, resultReceived = false, lastEvent = Date.now()
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-6000) })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      try {
        const event = JSON.parse(line)
        if (signal.aborted || this.snapshot.phase === 'stopping') return
        // Meter activity is independent of inference during a performance test.
        if (event.type === 'levels') {
          if (['testing', 'running', 'monitoring'].includes(this.snapshot.phase)) {
            const levels = realtimeLevelsSchema.safeParse(event.levels)
            if (levels.success) this.levelsChanged(levels.data)
          }
          return
        }
        lastEvent = Date.now()
        if (event.type === 'phase' && (monitor ? event.phase === 'monitoring' : ['warming', 'testing', 'starting', 'running'].includes(event.phase))) {
          const message = String(event.message)
          if (this.snapshot.phase !== event.phase || this.snapshot.message !== message) this.update({ phase: event.phase, message })
        }
        if (event.type === 'metrics' && !monitor) this.update({ metrics: realtimeMetricsSchema.parse(event.metrics), progress: Math.min(1, Math.max(0, Number(event.progress) || 0)) })
        if (event.type === 'error') failure = String(event.error)
        if (event.type === 'result' && test) {
          const metrics = realtimeMetricsSchema.parse(event.result)
          resultReceived = true
          const current = fingerprint === this.fingerprint()
          const passed = realtimePassed(config, metrics) && current
          const { hop, limit } = profileLimits(config)
          const queueStarved = metrics.underruns > (metrics.deviceUnderruns ?? 0)
          const reasons = !metrics.signalVerified ? (event.reason || '未识别到测试音') : [
            typeof event.reason === 'string' && event.reason,
            metrics.clockErrors > 0 && '音频时间戳异常',
            metrics.inputDrops + metrics.overflows > 0 && '音频缓冲丢包',
            queueStarved && (metrics.deviceUnderruns === undefined ? '输出出现欠载' : '分轨音频未及时供给'),
            !!metrics.deviceUnderruns && '播放设备输出缓冲欠载',
            !!metrics.lateFrames && '分轨结果迟到',
            metrics.p99Ms > hop * .8 && '处理余量不足', metrics.maxMs > hop && '单块处理超过时限',
            (metrics.latencyMs <= 0 || metrics.latencyMs > limit) && '设备链路延迟不达标'
          ].filter(Boolean).join('、')
          const message = !current ? '配置已变化，建议重新测试' : passed ? '性能测试通过，推荐使用当前配置'
            : `测试未通过，${reasons || '播放不稳定'}。不推荐使用当前配置，仍可直接开始。`
          this.assessment = current ? { fingerprint, status: passed ? 'passed' : 'notRecommended', message } : null
          this.update({ metrics, lastTest: { at: new Date().toISOString(), config: { ...config }, metrics }, progress: 1, message })
          this.save()
        }
      } catch { failure = '实时音频进程返回了无效状态'; controller.abort() }
    })
    const watchdog = setInterval(() => {
      // A slow inference can delay worker events even while native playback
      // continues. Explicit stop has its own timeout and device errors still
      // propagate through the worker's error/close events.
      if (signal.aborted || this.snapshot.phase === 'stopping') return
      if (!test && ['starting', 'running', 'monitoring'].includes(this.snapshot.phase)) return
      if (Date.now() - lastEvent > (this.snapshot.phase === 'warming' ? 120000 : 15000)) { failure = '实时音频进程响应超时，请重试'; controller.abort() }
    }, 1000)
    const code = await new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject) }).finally(() => { clearInterval(watchdog); lines.close() })
    if (failure) { this.assessment = null; this.update({ phase: 'failed', testStatus: 'untested', message: failure }); return }
    if (signal.aborted || this.snapshot.phase === 'stopping') return
    if (code !== 0 || (test && !resultReceived) || !test) throw new Error(stderr || '实时音频进程意外退出，请重试')
  }
  async stop(): Promise<RealtimeState> {
    try { this.flushMix() } catch { this.update({ message: '调音设置保存失败' }) }
    if (!this.session) return this.state()
    const pending = this.session
    this.update({ phase: 'stopping', message: '正在停止并释放音频设备' })
    if (this.child) this.child.stdin.write('{"op":"stop"}\n')
    else this.controller?.abort()
    const timer = setTimeout(() => this.controller?.abort(), 4000)
    await pending.finally(() => clearTimeout(timer))
    this.update({ message: this.assessment?.message ?? '已停止，可直接开始实时分轨' })
    return this.state()
  }
  devicesChanged(): void {
    // A default-device change or a new endpoint does not invalidate an
    // open stream. The native backend reports a lost endpoint directly.
    this.assessment = null
    if (this.activeFingerprint) this.activeFingerprint = this.fingerprint()
    if (!this.session) this.update({ testStatus: 'untested', message: '音频设备已变化，请确认来源和输出设备' })
  }
  async invalidate(message: string): Promise<void> {
    this.assessment = null
    // During setup, invalidation must not await its own session promise.
    this.controller?.abort()
    this.update({ testStatus: 'untested', message })
  }
  async shutdown(): Promise<void> {
    this.shuttingDown = true
    try { await this.stop() } finally { this.network.close() }
  }
  async openSetup(target: string): Promise<void> {
    const urls: Record<string, string> = { driver: 'https://vb-audio.com/Cable/', macDriver: 'https://existential.audio/blackhole/',
      routing: process.platform === 'win32' ? 'ms-settings:apps-volume' : 'x-apple.systempreferences:com.apple.Sound-Settings.extension',
      permission: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture' }
    if (!urls[target]) throw new Error('不支持的设置入口')
    await shell.openExternal(urls[target])
  }
}
