import { z } from 'zod'

export const REALTIME_CHANNEL = 'realtime-separation:command'
export const REALTIME_EVENT = 'realtime-separation:changed'
export const REALTIME_LEVELS = 'realtime-separation:levels'
export const REALTIME_TEST_SECONDS = 10
export const REALTIME_STEMS = ['vocals', 'bass', 'drums', 'other'] as const
export const DEMUCS_STEMS = ['vocals', 'bass', 'drums', 'guitar', 'piano', 'other'] as const
const peak = z.number().finite().nonnegative()
export const realtimeLevelsSchema = z.object({
  vocals: peak, bass: peak, drums: peak, other: peak, guitar: peak.optional(), piano: peak.optional(),
  left: peak.optional(), right: peak.optional(), reductionDb: peak.optional()
})
export type RealtimeLevels = z.infer<typeof realtimeLevelsSchema>
const baseLimits = {
  lowLatency: { hop: 60, limit: 300 },
  smooth: { hop: 320, limit: 1000 },
  buffered: { hop: 500, limit: 2000 }
} as const
const streamingLimits = {
  lowLatency: { hop: 80, limit: 300 },
  balanced: { hop: 80, limit: 400 },
  smooth: { hop: 160, limit: 500 },
  buffered: { hop: 240, limit: 850 }
} as const
export function profileLimits({ model, profile }: Pick<RealtimeConfig, 'model' | 'profile'>) {
  if (model === 'sprime-v2') return streamingLimits[profile]
  if (model === 'demucs') {
    if (profile !== 'smooth' && profile !== 'lowLatency') throw new Error('Demucs 不支持当前档位')
    return profile === 'smooth' ? { hop: 120, limit: 1000 } : baseLimits.lowLatency
  }
  if (profile === 'balanced') throw new Error('均衡档仅适用于 S′ v2')
  return baseLimits[profile]
}

const eq = z.number().min(-12).max(12)
const gain = z.number().min(-60).max(6)
const strip = z.object({
  gain,
  pan: z.number().min(-1).max(1),
  low: eq,
  mid: eq,
  high: eq,
  mute: z.boolean(),
  solo: z.boolean()
})
export type MixerStrip = z.infer<typeof strip>
const neutral: MixerStrip = { gain: 0, pan: 0, low: 0, mid: 0, high: 0, mute: false, solo: false }
export const defaultChannels = {
  vocals: { ...neutral }, bass: { ...neutral }, drums: { ...neutral }, other: { ...neutral }, guitar: { ...neutral }, piano: { ...neutral }
}
const master = z.object({ gain, mute: z.boolean() })
export const defaultMaster = { gain: 0, mute: false }
const mixerSettings = z.object({
  channels: z.object({ vocals: strip, bass: strip, drums: strip, other: strip, guitar: strip.default(neutral), piano: strip.default(neutral) }),
  master: master.default(defaultMaster)
})
// Original monitoring belongs to a live comparison, never to a saved route.
export const realtimeMixSchema = mixerSettings.extend({ original: z.boolean().default(false) })
export const realtimeConfigSchema = mixerSettings.extend({
  source: z.string().max(1024), output: z.string().max(1024),
  rate: z.union([z.literal(44100), z.literal(48000)]),
  model: z.enum(['base', 'sprime-v2', 'demucs']).default('base'),
  profile: z.enum(['smooth', 'lowLatency', 'balanced', 'buffered']), backend: z.enum(['auto', 'cpu', 'cuda', 'mps', 'vulkan', 'metal'])
}).refine(({ model, backend }) => backend === 'auto' || backend === 'cpu' ||
  (model === 'sprime-v2' ? backend === 'vulkan' || backend === 'metal' : backend === 'cuda' || backend === 'mps'),
{ message: '计算后端与分轨模型不匹配' })
  .refine(({ model, profile }) => model === 'sprime-v2' || profile !== 'balanced', { message: '均衡档仅适用于 S′ v2' })
  .refine(({ model, profile }) => model !== 'demucs' || profile !== 'buffered', { message: 'Demucs 不支持缓冲播放档' })
export type RealtimeConfig = z.infer<typeof realtimeConfigSchema>
export type RealtimeMix = z.infer<typeof realtimeMixSchema>
export interface RealtimeDevice { id: string; name: string; input: boolean; output: boolean; kind: 'loopback' | 'tap' | 'device'; rate?: number }
export const realtimeMetricsSchema = z.object({
  levels: z.record(z.string(), z.number().finite().nonnegative()).optional(),
  passed: z.boolean(), p99Ms: z.number().finite().nonnegative(), maxMs: z.number().finite().nonnegative(),
  latencyMs: z.number().finite().nonnegative(),
  currentLatencyMs: z.number().finite().nonnegative().optional(),
  signalVerified: z.boolean(),
  lateFrames: z.number().int().nonnegative().optional(),
  inputDrops: z.number().int().nonnegative(), underruns: z.number().int().nonnegative(),
  deviceUnderruns: z.number().int().nonnegative().optional(),
  overflows: z.number().int().nonnegative(), clockErrors: z.number().int().nonnegative()
})
export type RealtimeMetrics = z.infer<typeof realtimeMetricsSchema>
export interface RealtimeState {
  phase: 'idle' | 'waiting' | 'warming' | 'testing' | 'starting' | 'running' | 'monitoring' | 'stopping' | 'failed'
  config: RealtimeConfig; testStatus: 'untested' | 'passed' | 'notRecommended'; message: string; progress: number
  metrics: RealtimeMetrics | null
  lastTest: { at: string; config: RealtimeConfig; metrics: RealtimeMetrics } | null
}
export interface RealtimeCapabilities {
  supported: boolean; platform: string; ready: boolean; device: string; devices: RealtimeDevice[]; error?: string
  baseReady: boolean
  demucsReady?: boolean
  sprime?: { engine: boolean; weights: boolean }
}
export interface RealtimeSeparationApi {
  capabilities(): Promise<RealtimeCapabilities>
  state(): Promise<RealtimeState>
  configure(config: RealtimeConfig): Promise<RealtimeState>
  importSprime(): Promise<boolean>
  monitor(): Promise<RealtimeState>
  test(): Promise<RealtimeState>
  stop(): Promise<RealtimeState>
  start(): Promise<RealtimeState>
  mix(input: RealtimeMix): Promise<void>
  openSetup(target: 'routing' | 'driver' | 'permission' | 'macDriver'): Promise<void>
  onChanged(callback: (state: RealtimeState) => void): () => void
  onLevels(callback: (levels: RealtimeLevels) => void): () => void
}
export const DEFAULT_REALTIME_CONFIG: RealtimeConfig = { source: '', output: '', rate: 48000, model: 'base', profile: 'smooth', backend: 'auto', channels: defaultChannels, master: defaultMaster }

export function realtimePassed(config: RealtimeConfig, metrics: RealtimeMetrics): boolean {
  const { hop, limit } = profileLimits(config)
  return metrics.passed && metrics.signalVerified && metrics.p99Ms > 0 && metrics.p99Ms <= hop * .8 && metrics.maxMs >= metrics.p99Ms && metrics.maxMs <= hop
    && metrics.latencyMs > 0 && metrics.latencyMs <= limit
    && metrics.inputDrops === 0 && metrics.underruns === 0 && !metrics.lateFrames && metrics.overflows === 0 && metrics.clockErrors === 0
}

// The desktop uses one streaming engine. Keep the source, monitor output,
// performance profile and every saved strip when upgrading older mixes.
export function desktopRealtimeConfig(config: RealtimeConfig): RealtimeConfig {
  return { ...config, model: 'sprime-v2', rate: 48000, backend: 'auto' }
}

// Old six-stem sessions stored only a selection. Restore their routing and
// the audible selection without changing four-stem mixer preferences.
export function normalizeRealtimeConfig(input: unknown): RealtimeConfig {
  const legacy = z.object({
    stems: z.array(z.enum(DEMUCS_STEMS)).nonempty(),
    mode: z.enum(['remove', 'solo'])
  }).safeParse(input)
  if (!legacy.success || !input || typeof input !== 'object' || 'channels' in input) {
    return realtimeConfigSchema.parse(input)
  }
  const { stems, mode } = legacy.data
  const channels = Object.fromEntries(DEMUCS_STEMS.map(stem => [stem, {
    ...neutral, mute: mode === 'remove' && stems.includes(stem), solo: mode === 'solo' && stems.includes(stem)
  }]))
  return realtimeConfigSchema.parse({ ...input, model: 'demucs', channels })
}
