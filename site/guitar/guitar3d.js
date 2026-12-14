import {
  Box3, Color, CylinderGeometry, DataTexture, DirectionalLight, DoubleSide, DynamicDrawUsage, GLTFLoader,
  LinearFilter, LinearMipmapLinearFilter, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, NeutralToneMapping,
  PerspectiveCamera, PCFShadowMap, PlaneGeometry, PMREMGenerator, RepeatWrapping,
  Scene, ShadowMaterial, Vector3, WebGLRenderer,
} from './vendor/three.js'
import { clamp, modelFrets, pitch } from './music.js'

// GLBs use millimetres, with the nut at x=0, high E towards +Y and the fretboard at z=0.
const wireX = (length, fret) => length * (1 - 2 ** (-fret / 12))
const centerX = (length, fret) => fret >= 1
  ? (wireX(length, fret - 1) + wireX(length, fret)) / 2 : -6 + fret * (6 + wireX(length, 1) / 2)
const specs = {
  lp: [628, 390, 35, 52, './models/lp.glb'],
  tele: [648, 320, 35, 52, './models/tele.glb'],
  prs: [635, 254, 35, 52, './models/prs.glb'],
  jem: [648, 400, 35, 54, './models/jem.glb'],
  bass: [864, 241, 33, 57, './models/bass.glb'],
}
function dimensions(model) {
  const [length, radius, nut, bridge, file] = specs[model]
  const frets = modelFrets[model]
  const gauges = model === 'bass' ? [1.14, 1.65, 2.16, 2.66] : [.31, .39, .49, .68, .92, 1.17]
  const spacing = u => (nut + (bridge - nut) * u) / (gauges.length - 1)
  return { length, radius, file, frets, gauges, spacing, stringY: (string, u) => ((gauges.length + 1) / 2 - string) * spacing(u) }
}
const gold = '#ffd45c'
const teal = '#89f2e5'
const segments = 320
const sides = 10
const distance = 1580

function makeStrings(scene, { length, gauges }) {
  // Tangled aliasing on wound strings is particularly conspicuous while panning.
  // A mipmapped helical stripe resolves to the average nickel colour as we zoom out.
  const pixels = new Uint8Array(32 * 4)
  const penumbra = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) {
    const v = 255 - 185 * Math.cos(i * Math.PI / 32) ** 6
    pixels.set([v, v, v, 255], i * 4)
    penumbra[i * 4 + 3] = 72 * Math.sin(i * Math.PI / 31) ** 4
  }
  // A submillimetre string is narrower than a pixel of a full-instrument shadow
  // map. Project its soft shadow separately, leaving that map static during play.
  const shade = new DataTexture(penumbra, 1, 32)
  shade.magFilter = shade.minFilter = LinearFilter
  shade.needsUpdate = true
  const winding = new DataTexture(pixels, 32, 1)
  winding.wrapS = RepeatWrapping
  winding.magFilter = LinearFilter
  winding.minFilter = LinearMipmapLinearFilter
  winding.generateMipmaps = winding.needsUpdate = true
  const nickel = new MeshStandardMaterial({ color: 0xfff9f0, roughness: .26, metalness: .62 })
  const wound = nickel.clone()
  wound.map = winding
  return gauges.map((diameter, i) => {
    const geometry = new CylinderGeometry(1, 1, length, sides, segments, true)
    geometry.rotateZ(-Math.PI / 2).translate(length / 2, 0, 0)
    const { position, normal, uv } = geometry.attributes
    position.setUsage(DynamicDrawUsage)
    for (let j = 0; j < position.count; j++) {
      uv.setX(j, position.getX(j) / (.22 + diameter * .24) + uv.getX(j))
    }
    const mesh = new Mesh(geometry, gauges.length === 6 && i < 3 ? nickel : wound)
    const shadow = new Mesh(new PlaneGeometry(length, 1, segments),
      new MeshBasicMaterial({ map: shade, transparent: true, opacity: .45 + .42 * diameter, depthWrite: false }))
    const projection = shadow.geometry.attributes.position.setUsage(DynamicDrawUsage)
    shadow.frustumCulled = mesh.frustumCulled = false
    scene.add(mesh, shadow)
    return { position, normal, diameter, projection, string: i + 1 }
  })
}

// A fretted string goes from the nut to the pressed fret crown, then to the saddle.
// Only the speaking length vibrates. Slow the carrier so its motion is legible at 60 Hz.
function deform(strings, frame, { length, stringY, radius: boardRadius }, scale) {
  const { active, time, track, playing, bend, fret } = frame
  for (const wire of strings) {
    const note = active.find(n => n.string === wire.string)
    const age = note ? Math.max(0, time - note.start) : 0
    const pressed = track.capo + (note ? fret(note) : 0)
    wire.stop = wireX(length, pressed) / length
    wire.pull = note ? clamp(bend(note), -4, 4) * (wire.string <= strings.length / 2 ? -4.4 : 4.4) : 0
    const y = stringY(wire.string, wire.stop) + wire.pull
    wire.lift = pressed > 0 ? 1.07 + wire.diameter * .5 - y * y / (2 * boardRadius) : 1.7
    wire.phase = note ? age * Math.PI * 2 * (5 + (note.midi - 40) * .09) : 0
    wire.amplitude = note && playing ? 1.95 * Math.exp(-age * (note.dead ? 32 : 2.3)) : 0
  }
  for (let i = 0; i <= segments; i++) {
    const u = 1 - i / segments
    for (const wire of strings) {
      const t = (u - wire.stop) / (1 - wire.stop)
      const offset = u < wire.stop ? u / wire.stop : 1 - t
      const wave = t <= 0 ? 0 : wire.amplitude * (
        Math.sin(Math.PI * t) * Math.sin(wire.phase) +
        .36 * Math.sin(2 * Math.PI * t) * Math.sin(2.02 * wire.phase + .5)
      )
      wire.y = stringY(wire.string, u) + wire.pull * offset + wave
      wire.z = u < wire.stop ? 1.7 + (wire.lift - 1.7) * offset : wire.lift + (4 - wire.lift) * t
    }
    // A large bend pushes neighbouring strings along instead of passing through them.
    for (let j = 1; j < strings.length; j++) {
      if (strings[j].pull <= 0) strings[j].y = Math.min(strings[j].y, strings[j - 1].y - 1.5)
    }
    for (let j = strings.length - 2; j >= 0; j--) {
      strings[j].y = Math.max(strings[j].y, strings[j + 1].y + 1.5)
    }
    for (const wire of strings) {
      const radius = Math.max(wire.diameter * .5, .56 / scale)
      const x = u * length + wire.z * .44
      const y = wire.y - wire.z * .56
      const z = .14 - y * y / (2 * boardRadius)
      const spread = radius + wire.z * .55
      wire.projection.setXYZ(segments - i, x, y + spread, z)
      wire.projection.setXYZ(2 * segments + 1 - i, x, y - spread, z)
      for (let j = i * (sides + 1); j < (i + 1) * (sides + 1); j++) {
        wire.position.setY(j, wire.y + wire.normal.getY(j) * radius)
        wire.position.setZ(j, wire.z + wire.normal.getZ(j) * radius)
      }
    }
  }
  for (const wire of strings) wire.position.needsUpdate = wire.projection.needsUpdate = true
}

// Interpolate the camera's world-space extent, so a close-up of a new position
// always passes through the intervening strings, even when switching from whole.
function framing(frame, { length, frets, gauges }, bounds, w, h, inspectX) {
  if (frame.range === 'whole') {
    const center = bounds.getCenter(new Vector3())
    const size = bounds.getSize(new Vector3())
    const tilt = .155
    const depth = size.y * Math.cos(tilt) + size.z * Math.sin(tilt)
    return [center.x, center.y + center.z * Math.tan(tilt) - 4, 1.07 * Math.max(depth, size.x * h / w), tilt]
  }
  const [lo, hi] = frame.range === 'neck' ? [0, frets] : frame.focus
  const left = lo > 0 ? wireX(length, lo - 1) : -14
  const right = wireX(length, hi) + (frame.range === 'neck' ? 10 : 5)
  const gutter = clamp(w * .042, 28, 65)
  const label = clamp(h * .14, 20, 45)
  const fitHeight = (h - label) / (47 + (gauges.length === 4 ? 32 : 19) * right / length)
  const scale = Math.min((w - gutter) / (right - left), fitHeight)
  if (inspectX != null && scale < fitHeight) {
    // Keep the touch position relative to the original overview, even as
    // the lens moves. At either end stop panning at the nut or last fret.
    const at = left + (right - left) * (inspectX - gutter) / (w - gutter)
    const half = (w - gutter) / (2 * fitHeight)
    const x = clamp(at, left + half, right - half) - gutter / (2 * fitHeight)
    return [x, label / (2 * fitHeight), h / fitHeight, .085]
  }
  const x = (left + right - gutter / scale) / 2
  const center = Math.min(x, Math.max(length * .36, length * .788 - w / (2 * scale)))
  return [center, label / (2 * scale), h / scale, .085]
}

function circle(ctx, x, y, radius, label, kind, showLabel = radius >= 5.4) {
  const active = kind === 'active'
  const root = kind === 'root'
  const line = active ? '#fff7cc' : root || kind === 'target' ? gold : teal
  ctx.save()
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, Math.PI * 2)
  ctx.fillStyle = active ? gold : !showLabel ? (root ? '#dd903c' : '#16625c') : root ? '#744015ee' : '#09202bf0'
  ctx.shadowColor = active ? '#ffae00' : '#000'
  ctx.shadowBlur = active ? radius * 1.15 : 4
  ctx.fill()
  if (active) ctx.fill()
  ctx.shadowBlur = 0
  ctx.strokeStyle = line
  ctx.lineWidth = clamp(radius / 6, .9, 1.8)
  ctx.stroke()
  if (showLabel) {
    ctx.fillStyle = active ? '#171204' : line
    ctx.font = `${active ? 700 : 600} ${Math.max(7, Math.round(1.18 * radius))}px system-ui, sans-serif`
    ctx.fillText(label, x, y, radius * 1.75)
  }
  ctx.restore()
}

function arrow(ctx, x, y, endX, endY, r) {
  if (endX - x < r * 2.8) return
  const dx = endX - x
  const tip = endX - r - 3
  ctx.strokeStyle = ctx.fillStyle = gold
  ctx.lineWidth = Math.max(2, r * .16)
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.bezierCurveTo(x + .43 * dx, y - 2 * r, endX - .38 * dx, endY + r, tip, endY)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(tip, endY)
  ctx.lineTo(tip - .76 * r, endY - .15 * r)
  ctx.lineTo(tip - .52 * r, endY + .6 * r)
  ctx.fill()
}

function overlay(ctx, w, h, view, spec, frame, strings) {
  const [cx, cy, span, tilt] = view
  const scale = h / span
  const projection = (y, z) => scale * distance / (distance + (y - cy) * Math.sin(tilt) - z * Math.cos(tilt))
  const px = (x, y = 0) => w * .5 + (x - cx) * projection(y, 2)
  const py = (y, z = 2) => h * .5 - ((y - cy) * Math.cos(tilt) + z * Math.sin(tilt)) * projection(y, z)
  const { range, active, track, markers } = frame
  const whole = range === 'whole'
  const { length, stringY, frets } = spec
  const spacing = spec.spacing(cx / length) * scale
  const radius = whole ? clamp(spacing * .44, 2.8, 6) : clamp(spacing * .433, 4, 21)
  const gutter = clamp(w * .042, 28, 65)
  // Use the narrow end to choose one consistent label style for the neck.
  const neckLabels = spec.spacing(0) * scale >= 9.6
  ctx.clearRect(0, 0, w, h)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (!whole && spacing > 5) {
    const fade = ctx.createLinearGradient(0, 0, gutter * 1.45, 0)
    fade.addColorStop(0, '#130e0a')
    fade.addColorStop(.65, '#130e0af5')
    fade.addColorStop(1, '#130e0a00')
    ctx.fillStyle = fade
    ctx.fillRect(0, 0, gutter * 1.45, h)
    ctx.save()
    ctx.shadowBlur = 4
    ctx.shadowColor = 'black'
    ctx.fillStyle = '#edeff2'
    const font = Math.round(clamp(Math.min(h * .076, scale * 6.2), 12, 24))
    ctx.font = `500 ${font}px system-ui, sans-serif`
    const top = Math.max(font * .7, py(25 + 10 * cx / length) - font * .76)
    for (let fret = 0; fret <= frets; fret++) {
      const x = px(centerX(length, fret))
      if (x < gutter || x > w - font) continue
      if (scale < 1.8 && ![1, 3, 5, 7, 9, 12, 15, 17, 19, 21, 24].includes(fret)) continue
      if (scale < .85 && [17, 21].includes(fret)) continue
      ctx.strokeStyle = '#140d08c9'
      ctx.lineWidth = Math.max(2, font * .17)
      ctx.lineJoin = 'round'
      ctx.strokeText(fret, x, top)
      ctx.fillText(fret, x, top)
    }
    if (spacing > 10) {
      ctx.font = `500 ${Math.min(font, spacing * .84)}px system-ui, sans-serif`
      const u = clamp((cx + (gutter - w / 2) / scale) / length, 0, 1)
      track.tuning.forEach((midi, i) => {
        ctx.fillText(pitch(midi), gutter * .51, py(stringY(i + 1, u)))
      })
    }
    ctx.restore()
  }

  if (range === 'neck' && !neckLabels && py(26) > 42) {
    ctx.fillStyle = '#cbbcac'
    ctx.font = '12px system-ui, sans-serif'
    ctx.fillText('按住放大 · 左右滑动查看', w / 2, 15)
  }
  const points = markers.map(m => {
    const note = m.kind === 'active' && active.find(n => n.string === m.string)
    const fret = track.capo + (note ? frame.fret(note) : m.fret)
    const x = centerX(length, fret)
    const pull = note ? strings[m.string - 1].pull : 0
    const y = stringY(m.string, x / length) + pull
    const r = range === 'neck' ? clamp(.416 * spec.spacing(x / length) * scale, 1.8, 21) : radius
    return { ...m, note, x: px(x, y), y: py(y), r }
  }).filter(p => whole || (p.x > gutter - 3 && p.x < w - p.r))
  const sounding = points.filter(p => p.kind === 'active')
  for (const p of points) {
    if (p.kind === 'active' || whole || (range === 'focus' && radius < 7)) continue
    if (sounding.some(a => Math.hypot(a.x - p.x, a.y - p.y) < .95 * (p.r + a.r))) continue
    if (p.dim) ctx.globalAlpha = .62
    circle(ctx, p.x, p.y, p.r, p.label, p.kind, range === 'neck' ? neckLabels : undefined)
    if (p.dim) ctx.globalAlpha = 1
  }
  for (const p of sounding) {
    if (range === 'focus' && p.note?.bend?.length) {
      const rise = p.note.bend.reduce((max, b) => Math.max(max, b.semitones), 0)
      const x = centerX(length, track.capo + p.note.fret + rise)
      const y = py(stringY(p.string, x / length))
      if (rise > 0 && track.capo + p.note.fret + rise <= frets && px(x) < w - radius && px(x) - p.x > radius * 2) {
        arrow(ctx, p.x, p.y, px(x), y, radius)
        circle(ctx, px(x), y, radius, frame.label(Math.round(p.note.midi + rise), p.note.fret + rise), 'target')
      }
    }
    circle(ctx, p.x, p.y, Math.max(p.r, 3), p.label, 'active', range === 'neck' ? neckLabels : undefined)
  }
}

// A black studio with softboxes and narrow side reflectors. Leave a flag
// between the front and rim lights: the arched top and polished hardware
// reflect the light/dark transitions as the lens pulls back.
function studioEnvironment(renderer, model) {
  const generator = new PMREMGenerator(renderer)
  const room = new Scene()
  room.background = new Color(.005, .009, .017)
  const panel = (x, y, z, w, h, intensity, tilt = 0, tint = 0xffffff) => {
    const color = new Color(tint).multiplyScalar(intensity)
    const light = new Mesh(new PlaneGeometry(w, h), new MeshBasicMaterial({ color, side: DoubleSide }))
    light.position.set(x, y, z)
    if (z !== 1) light.lookAt(0, 0, 0)
    light.rotateZ(tilt)
    room.add(light)
  }
  // Place the main box edge between the LP pickups. The narrower Tele neck
  // pickup reflects the black flag with a soft rim along the cover instead.
  panel(model === 'lp' ? -.133 : -.174, .23, 1, .22, .45, 2.7, .29, 0xd5e5ff)
  panel(.311, .106, 1, .035, .37, 2.8, -.56, 0xfff3d4)
  panel(-.207, .089, 1, .12, .02, 3.2, -.45, 0xe6f1ff)
  panel(.08, .55, 1, 1.35, .145, 3.4, .11)
  panel(-.08, -.16, 1, .85, .072, 4.2, -.12, 0xffedca)
  // Narrow strips of cooler sky and a warmer floor reflected in the flat
  // nickel covers. Their angle keeps each pickup and knob distinct.
  panel(.198, .19, 1, .153, .016, 1.8, .77, 0xcde6ff)
  panel(.127, .115, 1, .136, .015, 1.35, -.61, 0xffc881)
  panel(-.4, -.55, 1, 1.28, .12, 4, -.2, 0xffe7c0)
  panel(.81, -.03, 1, .105, 1.88, 7, -.07)
  panel(1, 0, -.32, .8, 1.6, 2.4)
  panel(-1, 0, .13, .54, 2.2, 2.8, 0, 0xc9ddff)
  panel(-.35, 1, .03, 1.55, .44, 4.6, .16)
  panel(.38, -1, -.48, 1.36, .27, 3.5, -.24)
  if (model === 'bass') panel(.398, .135, 1, .31, .95, 1.48, -.35, 0xfff4d9)
  if (model === 'jem') panel(.296, .091, 1, .23, .44, 1.5, -.37, 0xfffbf1)
  if (model === 'lp') panel(.24, .39, 1, .63, .08, 2.3, -.28, 0xfff3d5)
  const environment = generator.fromScene(room, .01, .05, 5, { size: 256 })
  for (const box of room.children) {
    box.material.dispose()
    box.geometry.dispose()
  }
  generator.dispose()
  return environment
}

function lightStudio(renderer, scene, guitar, model) {
  const environment = studioEnvironment(renderer, model)
  scene.environment = environment.texture
  scene.environmentIntensity = .86
  renderer.toneMapping = NeutralToneMapping
  renderer.toneMappingExposure = .84
  const key = new DirectionalLight(0xfff3e6, 1.45)
  key.position.set(-255, 365, 1000)
  key.target.position.x = 320
  key.castShadow = true
  key.shadow.mapSize.set(2048, 1024)
  Object.assign(key.shadow.camera, { left: -655, right: 655, top: 275, bottom: -275, near: 500, far: 1800 })
  key.shadow.camera.updateProjectionMatrix()
  key.shadow.normalBias = .25
  key.shadow.radius = 13
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  renderer.shadowMap.autoUpdate = false
  renderer.shadowMap.needsUpdate = true
  guitar.traverse(obj => {
    const m = obj.material
    if (!m) return
    obj.castShadow = !m.transparent
    obj.receiveShadow = true
    if (m.name === 'Rosewood and pearloid') m.color.setRGB(.73, .73, .72)
    if (m.name === 'Oxidized nickel' || m.name === 'Chrome plating') {
      // Keep local tarnish visible on the posts and screws. The two finishes
      // have a different baseline polish but use the same packed surface map.
      const polish = m.name === 'Chrome plating' ? .118 : .179
      m.roughness = m.roughnessMap ? polish / .205 : polish
    }
    if (['Bronze powder nitro', 'Butterscotch ash', 'Amber', 'Bakelite guard', 'Birch Green', 'Dark cherry sunburst'].includes(m.name)) {
      const { name, color, map, side, metalness, metalnessMap, roughness, roughnessMap } = m
      obj.material = new MeshPhysicalMaterial({
        name, color, map, side, metalness, metalnessMap, roughnessMap,
        transparent: m.transparent, opacity: m.opacity, depthWrite: m.depthWrite,
        roughness: roughness * (name === 'Bronze powder nitro' ? 1.04 : 1),
        clearcoat: name === 'Amber' ? 1 : .44,
        clearcoatRoughness: name === 'Amber' ? .08 : name === 'Dark cherry sunburst' ? .11 : .18,
      })
      m.dispose()
    }
    if (m.name === 'Nickel covers' || m.name === 'Stamped steel') {
      const polish = m.name === 'Nickel covers' ? .094 : .149
      m.roughness = m.roughnessMap ? polish / .205 : polish
    }
    if (m.map && (m.name === 'Nickel covers' || m.name === 'Chrome plating')) {
      m.bumpMap = m.map
      m.bumpScale = m.name === 'Chrome plating' ? .03 : .05
    }
  })
  const fill = new DirectionalLight(0xddeaff, .65)
  fill.position.set(.45, -.86, .46)
  scene.add(key, key.target, fill)
  return environment
}

// Decode embedded GLB images directly. The website's content security
// policy allows same-origin requests but blocks fetching temporary blob URLs.
export function embeddedTextures(parser) {
  return {
    name: 'BandBuddyEmbeddedTextures',
    loadTexture(index) {
      const { source } = parser.json.textures[index]
      const image = parser.json.images[source]
      if (image?.bufferView == null || typeof createImageBitmap !== 'function') return null
      return parser.loadTextureImage(index, source, {
        isImageBitmapLoader: true,
        load(_url, resolve, _progress, reject) {
          parser.getDependency('bufferView', image.bufferView)
            .then(bytes => createImageBitmap(new Blob([bytes], { type: image.mimeType }), { colorSpaceConversion: 'none' }))
            .then(resolve, reject)
        },
      })
    },
  }
}

export async function createGuitar(host, model, invalidate) {
  const spec = dimensions(model)
  const canvas = document.createElement('canvas')
  const labels = document.createElement('canvas')
  const ctx = labels.getContext('2d')
  const context = canvas.getContext('webgl2', { antialias: true, alpha: true })
  if (!context || !ctx) throw new Error('浏览器不支持 WebGL 2')
  const renderer = new WebGLRenderer({ canvas, context, antialias: true, alpha: true })
  const scene = new Scene()
  const camera = new PerspectiveCamera(10, 1, 600, 2600)
  let environment
  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    canvas.remove()
    labels.remove()
    environment?.dispose()
    const materials = new Set()
    scene.traverse(obj => {
      obj.geometry?.dispose()
      obj.shadow?.dispose()
      if (obj.material) materials.add(obj.material)
    })
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value?.isTexture) {
          value.dispose()
          value.image?.close?.()
        }
      }
      material.dispose()
    }
    renderer.dispose()
    if (!context.isContextLost()) renderer.forceContextLoss()
  }
  let bounds, strings, floor
  try {
    const url = new URL(spec.file, import.meta.url)
    const { scene: guitar } = await new GLTFLoader().register(embeddedTextures).loadAsync(url.href)
    scene.add(guitar)
    bounds = new Box3().setFromObject(guitar, true)
    environment = lightStudio(renderer, scene, guitar, model)
    // The model rests just above a transparent receiver, so the actual outline
    // and the raised headstock cast different shadows onto the site's backdrop.
    floor = new Mesh(new PlaneGeometry(1550, 750), new ShadowMaterial({ depthWrite: false }))
    floor.position.set(320, 0, bounds.min.z - 3)
    floor.receiveShadow = true
    scene.add(floor)
    strings = makeStrings(scene, spec)
  } catch (error) {
    dispose()
    throw error
  }
  for (const layer of [canvas, labels]) {
    layer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
    host.append(layer)
  }
  let width, height, dpr, view, from, target, started, lastFrame
  let inspectX, pointer, inspecting = false, duration
  host.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || !host.classList.contains('inspectable')) return
    pointer = event.pointerId
    host.setPointerCapture(pointer)
    inspectX = event.clientX - host.getBoundingClientRect().left
    invalidate()
  }
  host.onpointermove = event => {
    if (pointer !== event.pointerId) return
    inspectX = event.clientX - host.getBoundingClientRect().left
    invalidate()
  }
  host.onlostpointercapture = event => {
    if (pointer !== event.pointerId) return
    inspectX = pointer = null
    invalidate()
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  function draw(frame) {
    if (disposed) return
    if (context.isContextLost()) throw new Error('WebGL 上下文已丢失')
    const w = host.clientWidth
    const h = host.clientHeight
    if (w < 32 || !h) return
    const density = clamp(devicePixelRatio, 1.3, 2)
    if (width !== w || height !== h || dpr !== density) {
      if (view) view[2] *= h / height
      width = w
      height = h
      dpr = density
      renderer.setPixelRatio(dpr)
      renderer.setSize(w, h, false)
      labels.width = Math.round(w * dpr)
      labels.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      target = null
    }
    const now = performance.now()
    const compact = frame.range === 'neck' && w < 1100
    host.classList.toggle('inspectable', compact)
    if (!compact) inspectX = pointer = null
    const goal = framing(frame, spec, bounds, w, h, inspectX)
    if (!target || goal.some((value, i) => value !== target[i])) {
      // Dragging pans directly without restarting the zoom animation.
      if (!(inspecting && inspectX != null && target)) {
        from = view ?? goal
        duration = inspecting || inspectX != null ? 180 : 450
        started = now
      }
      inspecting = inspectX != null
      target = goal
      lastFrame = null
    }
    const t = reduced.matches || from === target ? 1 : Math.min(1, (now - started) / duration)
    const still = !frame.playing && t === 1
    const signature = still && JSON.stringify([frame.time, frame.range, frame.track.capo, frame.track.tuning, frame.markers, frame.labelMode])
    if (still && signature === lastFrame) return
    lastFrame = signature
    view = target.map((value, i) => from[i] + (value - from[i]) * t * t * (3 - 2 * t))
    const [x, y, span, tilt] = view
    floor.material.opacity = .18 * clamp((tilt - .085) / .07, 0, 1)
    floor.visible = floor.material.opacity > .001
    camera.fov = Math.atan(span / (2 * distance)) * 360 / Math.PI
    camera.aspect = w / h
    camera.position.set(x, y - Math.sin(tilt) * distance, Math.cos(tilt) * distance)
    camera.lookAt(x, y, 0)
    camera.updateProjectionMatrix()
    deform(strings, frame, spec, h / span)
    renderer.render(scene, camera)
    overlay(ctx, w, h, view, spec, frame, strings)
  }
  return { draw, dispose }
}
