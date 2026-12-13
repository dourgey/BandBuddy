// The public website is served as-is. Keep this reproducible vendor step off the deploy path.
import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('.', import.meta.url))
const vendor = fileURLToPath(new URL('../../site/tools/guitar/vendor/', import.meta.url))
await mkdir(vendor, { recursive: true })
const copy = (src, name) => copyFile(dir + 'node_modules/' + src, vendor + name)
for (const pkg of ['three', 'lucide', '@coderline/alphatab']) {
  await copy(pkg + '/LICENSE', pkg.split('/').pop() + '-LICENSE.txt')
}
await copy('@coderline/alphatab/dist/alphaTab.core.min.mjs', 'alphaTab.js')
// Keep vendor/Apache-2.0.txt alongside SONiVOX's copyright notice.
const soundfont = '@coderline/alphatab/dist/soundfont/'
await copy(soundfont + 'sonivox.sf2', 'sonivox.sf2')
await copy(soundfont + 'LICENSE', 'sonivox-LICENSE.txt')
const bundle = (file, contents) => build({
  stdin: { contents, resolveDir: dir }, format: 'esm', target: 'es2022',
  bundle: true, minify: true, legalComments: 'none', outfile: vendor + file,
})
await bundle('three.js', `
  export {
    Box3, Color, CylinderGeometry, DataTexture, DirectionalLight, DoubleSide, DynamicDrawUsage,
    LinearFilter, LinearMipmapLinearFilter, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
    NeutralToneMapping, PerspectiveCamera, PCFShadowMap, PlaneGeometry, PMREMGenerator, RepeatWrapping,
    Scene, ShadowMaterial, Vector3, WebGLRenderer
  } from 'three'
  export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
`)
await bundle('icons.js', `
  export { createElement, Guitar, Upload, CircleQuestionMark, Maximize, Minimize,
    Grid2x2, Box, ChevronDown, ChevronRight, ChevronLeft, Music, Play, Pause,
    SkipBack, StepBack, StepForward, Repeat, Volume2, VolumeX, X, RotateCcw,
    MoveUpRight, AudioLines, ArrowRight } from 'lucide'
`)
