import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBundledIrs } from './verify-bundled-irs.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(root, 'resources', 'tool-manifest.json'), 'utf8'))
const targetPlatform = process.env.BANDBUDDY_TOOL_PLATFORM ?? process.platform
const targetArch = process.env.BANDBUDDY_TOOL_ARCH ?? process.arch
const targetKey = `${targetPlatform}-${targetArch}`
const realtimeLibrary = targetPlatform === 'win32' ? 'bandbuddy-realtime-audio.dll' : 'libbandbuddy-realtime-audio.dylib'
const streamLibrary = targetPlatform === 'win32' ? 'bandbuddy-sprime.dll' : 'libbandbuddy-sprime.dylib'
const audioRoot = path.join(root, 'resources', 'audio-host', targetKey)
if (existsSync(path.join(audioRoot, streamLibrary)) || process.env.BANDBUDDY_SRF_SDK) {
  for (const file of [streamLibrary, 'SRF-LICENSE.txt', 'ggml-LICENSE.txt']) {
    if (!existsSync(path.join(audioRoot, file))) throw new Error('Missing streaming engine resource: ' + file)
  }
}
if (['win32', 'darwin'].includes(targetPlatform) && !existsSync(path.join(root, 'resources', 'audio-host', targetKey, realtimeLibrary))) {
  throw new Error(`Realtime audio component missing for ${targetKey}; run pnpm native:audio on the target platform`)
}
for (const file of [
  'offline_subroformer.py', 'realtime_worker.py', 'realtime_demucs.py', 'realtime_model.py', 'realtime_sprime.py', 'subroformer/model.py', 'subroformer/LICENSE',
  'subroformer/configs/sbroformer_base_4stem_silu.yaml', 'subroformer/frontend/subband/dsp3/LICENSE',
  'subroformer/frontend/subband/dsp3/csrc/shift_frequency_mps.metal'
]) {
  if (!existsSync(path.join(root, 'python', 'worker', file))) throw new Error('Missing realtime model resource: ' + file)
}
const target = manifest.targets[targetKey]
const bin = path.join(root, 'resources', 'bin')
const failures = []
verifyBundledIrs()
if (targetKey === 'win32-x64' && (existsSync(path.join(root, 'resources/separation', targetKey)) ||
    process.env.BANDBUDDY_REQUIRE_NATIVE_SIX === '1' || process.env.BANDBUDDY_REQUIRE_NATIVE_SIX_MODEL === '1')) {
  const engines = path.join(root, 'resources/separation', targetKey)
  const pins = {
    'onnxruntime.dll': '18370c375f07357fa5874344a9d9ac17e6b6fe1eb18b1dd209d79483b4470257',
    'onnxruntime_providers_shared.dll': '599629fa643707defe9156140ae5edd73531f221aa97b7585b1c9bb0a93586f8'
  }
  for (const file of ['bandbuddy-separate.exe', 'Demucs-LICENSE.txt', 'onnxruntime-LICENSE', 'onnxruntime-ThirdPartyNotices.txt', 'onnxruntime-Privacy.md',
    'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll', ...Object.keys(pins)]) {
    const source = path.join(engines, file)
    const info = statSync(source, { throwIfNoEntry: false })
    if (!info?.isFile() || !info.size || (pins[file] && createHash('sha256').update(readFileSync(source)).digest('hex') !== pins[file])) {
      throw new Error('Offline engine missing or invalid: ' + file + '. See native/separation/README.md and run pnpm native:separation.')
    }
  }
  const model = path.join(engines, 'htdemucs_6s.onnx')
  const info = statSync(model, { throwIfNoEntry: false })
  if ((info || process.env.BANDBUDDY_REQUIRE_NATIVE_SIX_MODEL === '1') &&
      (!info?.isFile() || info.size !== 114628114 ||
        createHash('sha256').update(readFileSync(model)).digest('hex') !== '23b8998567e2db1757c2ffe2956aaefbbdb9209e13112c2831c740aaeecf24fc')) {
    throw new Error('Offline model missing or invalid: htdemucs_6s.onnx. Run pnpm native:separation --model <graph>.')
  }
}

const modelRepo = 'Zzzzzzorz/BandBuddy-Models'
const modelMirror = `https://modelscope.cn/models/${modelRepo}/resolve`
const stems = JSON.parse(readFileSync(path.join(root, 'resources/model-catalog.json'), 'utf8'))
const guitars = 'https://huggingface.co/noblebarkrr/mvsepless_resources/resolve/46ca65d52c07635a4992fadb9c6b1644eb51fe7f'
const stemOrigins = new Map([
  ['six_stem', 'https://dl.fbaipublicfiles.com/demucs/hybrid_transformer'],
  ['shared_acoustic_electric', `https://www.modelscope.cn/models/${modelRepo}/resolve/fff674650e6dc94377ef16df8af75421c4ce142a`],
  ['lead_rhythm_hq', `${guitars}/mel_band_roformer`],
  ['acoustic_guitar_fast', `${guitars}/mdxnet`],
  ['electric_guitar_fast', `${guitars}/mdxnet`],
  ['lead_rhythm_fast', `${guitars}/htdemucs`]
])
if (stems.repository !== modelRepo || stems.revision !== 'v2.0.1' || stems.files?.length !== stemOrigins.size
  || new Set(stems.files.map(file => file.id)).size !== stemOrigins.size) failures.push('model-catalog: invalid release or model IDs')
for (const file of stems.files ?? []) {
  if (!stemOrigins.has(file.id) || !/^[\w.-]+$/.test(file.filename) || !/^[a-f0-9]{64}$/.test(file.sha256)
    || !Number.isSafeInteger(file.size) || file.size <= 0 || file.urls?.length !== 2
    || file.urls[0] !== `${modelMirror}/${stems.revision}/${file.filename}`
    || file.urls[1] !== `${stemOrigins.get(file.id)}/${file.filename}`) failures.push(`${file.id}: invalid stem model or download source`)
}

const beatThis = JSON.parse(readFileSync(path.join(root, 'resources/beat-this/manifest.json'), 'utf8'))
const beatWheel = path.join(root, 'resources/beat-this', beatThis.package.filename)
if (!existsSync(beatWheel) || createHash('sha256').update(readFileSync(beatWheel)).digest('hex') !== beatThis.package.sha256) failures.push('Beat This wheel: missing or sha256 mismatch')
if (!existsSync(path.join(root, 'resources/beat-this/LICENSE')) || beatThis.version !== 1
  || beatThis.model.id !== 'beat-this-final0' || beatThis.model.filename !== 'final0.ckpt'
  || beatThis.model.sha256 !== '8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331' || beatThis.model.size !== 81058141
  || beatThis.model.urls?.length !== 2
  || beatThis.model.urls[0] !== `${modelMirror}/21bca986212932da93630973f78af5b9579bbe61/final0.ckpt`
  || beatThis.model.urls[1] !== 'https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/final0.ckpt') failures.push('Beat This catalog/license: invalid')

if (!target) {
  console.error(`Unsupported desktop tool target: ${targetKey}`)
  process.exit(1)
}

for (const file of target.files) {
  const targetPath = path.join(bin, file.output)
  if (!existsSync(targetPath)) {
    failures.push(`${file.output}: missing`)
    continue
  }
  const digest = createHash('sha256').update(readFileSync(targetPath)).digest('hex')
  if (digest !== file.sha256) failures.push(`${file.output}: sha256 mismatch`)
}

// Config hashes must survive Windows checkouts and packaged resource copies.
const vocal = JSON.parse(readFileSync(path.join(root, 'resources/vocal-model-catalog.json'), 'utf8'))
const vocalOrigins = new Map([
  ['mel-karaoke-aufr33-viperx', 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models'],
  ['bs-karaoke-frazer-becruily', 'https://huggingface.co/becruily/bs-roformer-karaoke/resolve/f7849ae934209184dc288d1018cd8a76a7fc8b3c']
])
if (vocal.version !== 1 || vocal.repository !== modelRepo || vocal.downloadRevision !== 'vocal-v1.0' || !Array.isArray(vocal.models)
  || vocal.models.length !== vocalOrigins.size || !vocal.models.some(model => model.id === vocal.defaultModelId)
  || new Set(vocal.models.map(model => model.id)).size !== vocal.models.length) failures.push('vocal-model-catalog: invalid header or model IDs')
for (const model of vocal.models ?? []) {
  const mirror = `${modelMirror}/${vocal.downloadRevision}`
  const upstream = vocalOrigins.get(model.id)
  if (!upstream || !/^[\w.-]+\.ckpt$/.test(model.filename) || model.urls?.length !== 2 || model.urls[0] !== `${mirror}/${model.filename}`
    || model.urls[1] !== model.sourceUrl || model.sourceUrl !== `${upstream}/${model.filename}` || model.configUrl !== `${mirror}/${model.config}`) {
    failures.push(`${model.id}: invalid vocal model mirror or upstream`)
  }
  if (!/^[\w.-]+\.yaml$/.test(model.config) || !/^[a-f0-9]{64}$/.test(model.configSha256)
    || !/^[a-f0-9]{64}$/.test(model.sha256) || !Number.isSafeInteger(model.size) || model.size <= 0) {
    failures.push(`${model.id}: invalid vocal model metadata`)
    continue
  }
  const config = path.join(root, 'python/vocal_separator/configs', model.config)
  if (!existsSync(config)) failures.push(`${model.config}: missing`)
  else if (createHash('sha256').update(readFileSync(config)).digest('hex') !== model.configSha256) failures.push(`${model.config}: sha256 mismatch`)
}

if (failures.length) {
  console.error(`BandBuddy resources are incomplete for ${targetKey}:\n${failures.map((item) => `- ${item}`).join('\n')}\nFetch missing tools with pnpm tools:fetch; restore checked-in model catalogs/configs for configuration failures.`)
  process.exit(1)
}

console.log(`Verified ${target.files.length} fixed desktop resources for ${targetKey}.`)
console.log(`Verified ${stems.files.length} separation model sources and Beat This! package metadata.`)
console.log(`Verified ${vocal.models.length} pinned optional vocal model configurations; checkpoints are downloaded on demand.`)
