// Build the Win64 CPU runner. The model is optional and is never downloaded here.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Expected Windows x64')
const root = fileURLToPath(new URL('../', import.meta.url))
const source = path.join(root, 'native', 'separation')
const target = path.join(root, 'resources', 'separation', 'win32-x64')
const model = path.join(target, 'htdemucs_6s.onnx')
const modelSize = 114628114
const modelHash = '23b8998567e2db1757c2ffe2956aaefbbdb9209e13112c2831c740aaeecf24fc'
const usage = 'node scripts/build-separation.mjs [--model <path-to-htdemucs_6s-desktop7-core-legacy.onnx>]'
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  console.log(usage)
  process.exit(0)
}
if (args.length && (args.length !== 2 || args[0] !== '--model' || !args[1])) throw new Error(usage)
const modelSource = args.length ? path.resolve(args[1]) : model
const requireModel = args.length > 0 || process.env.BANDBUDDY_REQUIRE_NATIVE_SIX_MODEL === '1'
const work = path.join(source, 'build', 'win32-x64')
const version = '1.28.0'
const name = 'onnxruntime-win-x64-' + version
const archive = path.resolve(process.env.BANDBUDDY_ORT_ARCHIVE || path.join(work, name + '.zip'))
const url = 'https://github.com/microsoft/onnxruntime/releases/download/v' + version + '/' + name + '.zip'
const digest = 'abef733dacbe2f571547a7150b479b5cb9cc0df22f96c24983a42cadb1b4f8bc'
const dlls = {
  'onnxruntime.dll': '18370c375f07357fa5874344a9d9ac17e6b6fe1eb18b1dd209d79483b4470257',
  'onnxruntime_providers_shared.dll': '599629fa643707defe9156140ae5edd73531f221aa97b7585b1c9bb0a93586f8'
}

function run(command, args, capture = false) {
  const child = spawnSync(command, args, { cwd: work, windowsHide: true, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' })
  if (child.error) throw child.error
  if (child.status !== 0) throw new Error(command + ' failed ' + (child.stderr || child.status))
  return child.stdout?.trim()
}

function verify(file, expected) {
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (actual !== expected) throw new Error('SHA-256 mismatch for ' + file + ' (' + actual + ')')
}

function verifyModel(file) {
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info) throw new Error('Missing desktop 7-second model at ' + file + '. Supply a local model with ' + usage)
  if (!info.isFile() || info.size !== modelSize) throw new Error('Expected a ' + modelSize + '-byte model at ' + file)
  verify(file, modelHash)
}

const includeModel = requireModel || existsSync(modelSource)
if (includeModel) verifyModel(modelSource)
mkdirSync(work, { recursive: true })
const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
const vs = run(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  '-property', 'installationPath', '-utf8'], true)
if (!vs) throw new Error('MSVC x64 build tools missing')
const bundled = path.join(vs, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'CMake', 'bin', 'cmake.exe')
const cmake = process.env.CMAKE_EXECUTABLE || (existsSync(bundled) ? bundled : 'cmake')
const redist = path.join(vs, 'VC', 'Redist', 'MSVC')
const crt = readdirSync(redist).filter(v => /^14\.\d+\.\d+$/.test(v))
  .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  .flatMap(v => {
    const dir = path.join(redist, v, 'x64')
    return existsSync(dir) ? readdirSync(dir).filter(k => /^Microsoft\.VC\d+\.CRT$/i.test(k)).map(k => path.join(dir, k)) : []
  }).find(p => existsSync(path.join(p, 'vcruntime140_1.dll')))
if (!crt) throw new Error('MSVC app-local x64 redistributable files missing')

if (!existsSync(archive)) {
  if (process.env.BANDBUDDY_ORT_ARCHIVE) throw new Error('Specified ONNX Runtime archive not found')
  const temp = archive + '.' + process.pid + '.part'
  run('curl.exe', ['--fail', '--location', '--retry', '2', '--connect-timeout', '20', '--max-time', '360',
    '--proto', '=https', '--proto-redir', '=https', '--output', temp, url])
  verify(temp, digest)
  renameSync(temp, archive)
}
verify(archive, digest)
// Extract only headers, import library, runtime and notices. Omit ~400 MB of PDBs.
run(cmake, ['-E', 'tar', 'xf', archive, ...['include', 'lib/onnxruntime.lib', 'lib/onnxruntime.dll',
  'lib/onnxruntime_providers_shared.dll', 'LICENSE', 'Privacy.md', 'ThirdPartyNotices.txt'].map(k => name + '/' + k)])
const ort = path.join(work, name)
for (const [file, expected] of Object.entries(dlls)) verify(path.join(ort, 'lib', file), expected)
const build = path.join(work, 'cmake')
run(cmake, ['-S', source, '-B', build, '-A', 'x64', '-DORT_ROOT:PATH=' + ort.replaceAll('\\', '/'),
  '-DVC_REDIST_DIR:PATH=' + crt.replaceAll('\\', '/'), '-DCMAKE_INSTALL_PREFIX=' + target.replaceAll('\\', '/')])
run(cmake, ['--build', build, '--config', 'Release', '--parallel', '2'])
run(cmake, ['--install', build, '--config', 'Release'])
for (const [file, expected] of Object.entries(dlls)) verify(path.join(target, file), expected)
run(path.join(target, 'bandbuddy-separate.exe'), ['--version'])
copyFileSync(path.join(source, 'Demucs-LICENSE.txt'), path.join(target, 'Demucs-LICENSE.txt'))
if (modelSource !== model && (statSync(model, { throwIfNoEntry: false })?.size !== modelSize ||
    createHash('sha256').update(readFileSync(model)).digest('hex') !== modelHash)) {
  const temporary = model + '.' + process.pid + '.part'
  try {
    copyFileSync(modelSource, temporary)
    verifyModel(temporary)
    renameSync(temporary, model)
  } finally {
    rmSync(temporary, { force: true })
  }
}
if (includeModel) {
  verifyModel(model)
  console.log('Desktop six-stem model verified:', modelHash)
} else {
  console.log('Desktop six-stem CPU runner ready. BandBuddy will download the model on first use.')
}
