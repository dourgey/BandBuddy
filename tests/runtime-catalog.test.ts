import { describe, expect, it } from 'vitest'
import { assertProfileSystem, chooseRuntimeProfile, loadRuntimeProfiles, validateRuntimeProfile } from '../src/main/runtime-catalog.js'
import { readFile } from 'node:fs/promises'
import { modelCatalog } from '../src/main/model-catalog.js'

describe('committed complete runtime profiles', () => {
  it.each(['win32-x64', 'darwin-arm64'])('has immutable binary-only dependency closures for %s', async target => {
    const profiles = await loadRuntimeProfiles('resources', target)
    expect(profiles.length).toBeGreaterThan(0)
    for (const profile of profiles) {
      expect(profile.wheels.length).toBeGreaterThan(50)
      if (target === 'darwin-arm64') expect(profile.wheels.find(file => file.id === 'lameenc')?.filename).toMatch(/_arm64\.whl$/)
      expect(profile.wheels.every(file => file.version && file.sha256.length === 64 && file.urls.every(url => url.startsWith('https://')))).toBe(true)
      expect(profile.wheels.find(file => file.id === 'torch')?.version).toMatch(/^2\.11\.0/)
      expect(profile.wheels.find(file => file.id === 'soundfile')?.filename).not.toContain('-any.whl')
      expect(() => validateRuntimeProfile({ ...profile, wheels: profile.wheels.slice(0, 2) })).toThrow()
    }
  })
  it('uses architecture and driver gates and always has an independent CPU fallback', async () => {
    const profiles = await loadRuntimeProfiles('resources', 'win32-x64')
    expect(chooseRuntimeProfile(profiles, 'auto', { driverVersion: '590.0', computeCapability: '8.6' }).backend).toBe('cu130')
    expect(chooseRuntimeProfile(profiles, 'auto', { driverVersion: '573.0', computeCapability: '8.6' }).backend).toBe('cu128')
    expect(chooseRuntimeProfile(profiles, 'auto', { driverVersion: '590.0', computeCapability: '6.1' }).backend).toBe('cpu')
    expect(chooseRuntimeProfile(profiles, 'cuda', null).backend).toBe('cpu')
    expect(chooseRuntimeProfile(profiles, 'cpu', { driverVersion: '590.0', computeCapability: '8.6' }).backend).toBe('cpu')
  })
  it('rejects the macOS feature below its native wheel minimum before downloading', async () => {
    const [profile] = await loadRuntimeProfiles('resources', 'darwin-arm64')
    expect(profile!.wheels.find(w => w.id === 'onnxruntime')?.version).toBe('1.23.2')
    const incompatible = structuredClone(profile!)
    incompatible.wheels.find(w => w.id === 'onnxruntime')!.filename = 'onnxruntime-1.28.0-cp312-cp312-macosx_14_0_arm64.whl'
    expect(() => validateRuntimeProfile(incompatible)).toThrow('RUNTIME_WHEEL_SYSTEM_MISMATCH')
    expect(() => assertProfileSystem(profile!, '12.6.0')).toThrow('UNSUPPORTED_SYSTEM')
    expect(() => assertProfileSystem(profile!, '13.3.1')).toThrow('UNSUPPORTED_SYSTEM')
    expect(() => assertProfileSystem(profile!, '13.4')).not.toThrow()
    expect(() => assertProfileSystem(profile!, '13.6.9')).not.toThrow()
    expect(() => assertProfileSystem(profile!, '14.0')).not.toThrow()
  })
  it('preserves every original model file, size and hash', async () => {
    const catalog = await modelCatalog('resources'), worker = await readFile('python/worker/model_download.py', 'utf8')
    expect(catalog.files).toHaveLength(6)
    for (const artifact of catalog.files) { expect(worker).toContain(artifact.sha256); expect(worker).toContain(artifact.filename); expect(worker.replaceAll('_', '')).toContain(String(artifact.size)) }
  })
  it('pins the verified Beat This! mirror and retains the JKU original as a fallback', async () => {
    const { model } = JSON.parse(await readFile('resources/beat-this/manifest.json', 'utf8'))
    expect(model).toMatchObject({
      id: 'beat-this-final0', filename: 'final0.ckpt', size: 81058141,
      sha256: '8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331',
      urls: [
        'https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/21bca986212932da93630973f78af5b9579bbe61/final0.ckpt',
        'https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/final0.ckpt'
      ]
    })
  })
  it('pins the domestic mirror and a byte-compatible upstream for each offline and vocal checkpoint', async () => {
    const stems = await modelCatalog('resources')
    for (const file of stems.files) {
      expect(file.urls).toHaveLength(2)
      expect(file.urls[0]).toBe(`https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/v2.0.1/${file.filename}`)
      const backup = new URL(file.urls[1]!)
      expect(backup.protocol).toBe('https:')
      expect(backup.pathname.endsWith('/' + file.filename)).toBe(true)
      if (file.id === 'six_stem') expect(backup.hostname).toBe('dl.fbaipublicfiles.com')
      else {
        expect(backup.hostname).toBe(file.id === 'shared_acoustic_electric' ? 'www.modelscope.cn' : 'huggingface.co')
        expect(backup.pathname).toMatch(/\/resolve\/[a-f0-9]{40}\//)
      }
    }
    const vocal = JSON.parse(await readFile('resources/vocal-model-catalog.json', 'utf8'))
    expect(vocal.models).toHaveLength(2)
    for (const model of vocal.models) {
      expect(model.urls).toEqual([`https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/vocal-v1.0/${model.filename}`, model.sourceUrl])
      expect(['github.com', 'huggingface.co']).toContain(new URL(model.sourceUrl).hostname)
    }
  })
})
