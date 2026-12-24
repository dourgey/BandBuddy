import { expect, it, vi } from 'vitest'
import { fixtureDetail, fixtureSongs } from '../src/renderer/src/fixtures.js'
import { RehearsalRecordingService } from '../src/main/rehearsal-recording.js'
import { runProcess } from '../src/main/process.js'

vi.mock('../src/main/process.js', () => ({ runProcess: vi.fn(async () => ({ code: 0 })) }))

it('keeps missing or silent solo stems out of rehearsal and routes click volume outside master', async () => {
  const song = fixtureDetail(fixtureSongs[0]!)
  song.sourceFormat = 'existing-stems'
  song.stems = song.stems.filter(s => s.type === 'lead_vocals' || s.type === 'bass')
  Object.assign(song.practice.tracks.find(t => t.stemType === 'bass')!, { solo: true, gainDb: -60 })
  song.practice.tracks.find(t => t.stemType === 'drums')!.solo = true
  Object.assign(song.practice, { metronomeEnabled: true, masterGainDb: -12, metronomeGainDb: -6 })
  const service = Object.assign(Object.create(RehearsalRecordingService.prototype), {
    paths: { resolveLibraryPath: (_root: string, rel: string) => rel },
    database: {
      getActiveStemFiles: () => song.stems.map(stem => ({ type: stem.type, relPath: stem.type + '.flac' })),
      getSettings: () => ({ libraryRoot: 'mock' })
    },
    media: { tool: async () => 'ffmpeg' }
  })
  await service.renderSongSegment(song, 0, 10000, 48000, 'ignored.wav', new AbortController().signal)
  const args = vi.mocked(runProcess).mock.calls[0]![1]
  expect(args).toContain('lead_vocals.flac')
  expect(args).not.toContain('bass.flac')
  const filter = args[args.indexOf('-filter_complex') + 1]
  expect(filter).toContain('volume=0.25118864[music]')
  expect(filter).toContain('volume=0.50118723[click]')
  expect(filter).toContain('[music][click]amix=inputs=2')
})
