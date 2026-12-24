import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RecordingDeviceInfo } from '@shared/domain.js'
import { recordingAudioSettingsSchema } from '@shared/ipc.js'
import { RecordingService } from '../src/main/recording.js'

const output: RecordingDeviceInfo = {
  backend: 'wasapi-shared', id: 'wasapi-shared:1', endpointId: 'manual', name: 'USB DAC',
  inputChannels: 0, outputChannels: 2, duplexChannels: 0, defaultInput: false, defaultOutput: false,
  sampleRates: [48_000], preferredSampleRate: 48_000
}
const devices: RecordingDeviceInfo[] = [
  { ...output, id: 'wasapi-shared:0', endpointId: 'input', name: 'Guitar', inputChannels: 1, outputChannels: 0, defaultInput: true },
  output,
  { ...output, id: 'wasapi-shared:2', endpointId: 'default', name: 'Speakers', defaultOutput: true },
  { ...output, id: 'wasapi-exclusive:3', backend: 'wasapi-exclusive', endpointId: 'realtime' },
  { ...output, id: 'wasapi-shared:3', endpointId: 'realtime', sampleRates: [44_100], preferredSampleRate: 44_100 },
  { ...output, id: 'wasapi-shared:4', endpointId: 'mono', outputChannels: 1 }
]

function recording(backend: 'auto' | 'wasapi-shared', outputDeviceId = '') {
  const recordingAudio = recordingAudioSettingsSchema.parse({
    backend, inputDeviceId: '', outputDeviceId, inputChannelMode: 'mono', inputChannels: [0],
    sampleRate: 0, bufferFrames: 128, alignmentOffsetMs: 0
  })
  const database = { getSettings: () => ({ recordingAudio }) }
  const host = { onEvent: vi.fn(), devicesForSession: async () => devices }
  return new RecordingService({} as never, database as never, {} as never, host as never, {} as never, vi.fn(), vi.fn(), vi.fn())
}

describe('Arsenal monitor output routing on Windows', () => {
  beforeEach(() => { vi.spyOn(process, 'platform', 'get').mockReturnValue('win32') })
  afterEach(() => { vi.restoreAllMocks() })

  it.each(['auto', 'wasapi-shared'] as const)('follows the shared stereo endpoint with %s and leaves the saved default intact', async backend => {
    const service = recording(backend)
    await expect(service.arsenalDeviceConfiguration('realtime')).resolves.toMatchObject({
      backend: 'wasapi-shared', inputDeviceId: 'wasapi-shared:0', outputDeviceId: 'wasapi-shared:3',
      outputEndpointId: 'realtime', outputName: 'USB DAC', sampleRate: 44_100, inputSampleRate: 48_000
    })
    await expect(service.arsenalDeviceConfiguration()).resolves.toMatchObject({
      outputDeviceId: 'wasapi-shared:2', outputEndpointId: 'default', outputName: 'Speakers', sampleRate: 48_000
    })
  })

  it('keeps the explicit output even if another device with the same name is preferred', async () => {
    const service = recording('wasapi-shared', 'wasapi-shared:1')
    await expect(service.arsenalDeviceConfiguration('realtime')).resolves.toMatchObject({
      outputDeviceId: 'wasapi-shared:1', outputEndpointId: 'manual'
    })
  })

  it.each(['missing', 'input', 'mono', 'wasapi-shared:3', 'USB DAC'])('falls back to the system default for an unavailable stereo endpoint %s', async preferred => {
    await expect(recording('auto').arsenalDeviceConfiguration(preferred)).resolves.toMatchObject({
      outputDeviceId: 'wasapi-shared:2', outputEndpointId: 'default'
    })
  })
})
