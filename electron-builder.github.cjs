const fs = require('node:fs/promises')
const path = require('node:path')

module.exports = {
  extends: './electron-builder.unsigned.yml',
  directories: { output: 'release-github' },
  // electron-builder concatenates inherited extraResources. Filter the staged
  // copy after all resources have been collected, before NSIS/ZIP creation.
  async afterPack({ appOutDir, electronPlatformName }) {
    if (electronPlatformName !== 'win32') throw new Error('Expected a Windows build')
    const resources = path.join(appOutDir, 'resources')
    const engine = path.join(resources, 'separation', 'win32-x64')
    await fs.access(path.join(resources, 'audio-host', 'win32-x64', 'bandbuddy-sprime.dll'))
    await fs.access(path.join(engine, 'bandbuddy-separate.exe'))
    await fs.rm(path.join(engine, 'htdemucs_6s.onnx'), { force: true })
    const files = await fs.readdir(resources, { recursive: true })
    const weights = files.filter(file => /\.(onnx|ckpt|gguf|pt|pth|safetensors|th|nam)$/i.test(file))
    if (weights.length) throw new Error('Unexpected weights in GitHub build: ' + weights.join(', '))
  }
}
