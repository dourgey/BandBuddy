import {
  Color, DirectionalLight, DoubleSide, GLTFLoader, Mesh, MeshBasicMaterial, NeutralToneMapping,
  PCFShadowMap, PMREMGenerator, PerspectiveCamera, PlaneGeometry, Scene, Vector3, WebGLRenderer,
} from './vendor/three.js'
import { embeddedTextures } from './guitar3d.js'
import { clamp, upperBound } from './music.js'

// Coordinates in millimetres, in each instrument's local frame. The kick
// and hat pedal have their own mechanics, so neither consumes a drumstick.
const contact = {
  Kick: [0, 25, 2], Snare: [-17, -14, 4], High: [0, -15, 3], Low: [0, -15, 3],
  Floor: [0, -19, 4], Hat: [78, -83, -18], Crash: [89, -131, -32],
  China: [-80, -146, -35], Ride: [-134, -97, -34],
}
const cymbals = ['Hat', 'Crash', 'China', 'Ride']

function events(notes) {
  const hits = Object.fromEntries(Object.keys(contact).map(id => [id, []]))
  const hands = [[], []]
  for (const note of notes) {
    const id = note.target
    const { start, velocity = .85, midi } = note
    const hit = { start, velocity, id, midi }
    hits[id].push(hit)
    if (id === 'Kick' || midi === 44) continue
    let hand = ['Snare', 'High', 'Crash'].includes(id) ? 0 : 1
    const a = hands[hand].at(-1), b = hands[1 - hand].at(-1)
    // Alternate rapid rolls. Keep the previous hand on a cymbal if the
    // other is needed for a simultaneous snare or tom.
    if (a && (start === a.start || (start - a.start < .12 && a.id === id &&
      (!b || start - b.start > start - a.start)))) hand = 1 - hand
    if (hands[hand].at(-1)?.start !== start) hands[hand].push(hit)
  }
  return { hits, hands }
}

function studio(renderer, scene) {
  const room = new Scene()
  room.background = new Color(.026, .032, .046)
  for (const [x, y, z, w, h, tint, power] of [
    [-1, .3, .65, 1.1, 1.6, 0xfff3d9, 3.4], [1, -.2, .48, .43, 1.8, 0xb3daff, 4.1],
    [.4, .56, 1, 1.8, .26, 0xfff4dd, 3.7], [-.3, -.7, 1, 1.63, .58, 0xfff8ec, 2.3],
    [.44, 1, .26, 1.64, .23, 0xffdfa6, 4.1], [-.46, 1, .59, .82, .095, 0xdce4ff, 3.3],
    [-.6, -1, .1, .18, 1.51, 0xffffff, 3.6], [.34, -.26, -1, 1.68, 1.33, 0xa6b9cc, .52],
  ]) {
    const box = new Mesh(new PlaneGeometry(w, h),
      new MeshBasicMaterial({ color: new Color(tint).multiplyScalar(power), side: DoubleSide }))
    box.position.set(x, y, z)
    box.lookAt(0, 0, 0)
    room.add(box)
  }
  const generator = new PMREMGenerator(renderer)
  const env = generator.fromScene(room, .015, .05, 5, { size: 128 })
  for (const box of room.children) {
    box.geometry.dispose()
    box.material.dispose()
  }
  generator.dispose()
  scene.environment = env.texture
  scene.environmentIntensity = .94
  renderer.toneMapping = NeutralToneMapping
  renderer.toneMappingExposure = .92
  const key = new DirectionalLight(0xfff3e6, 1.92)
  key.position.set(-620, -560, 2300)
  key.target.position.set(0, 350, 650)
  key.castShadow = true
  key.shadow.mapSize.set(2048, 2048)
  Object.assign(key.shadow.camera, { left: -1150, right: 1150, top: 900, bottom: -900, near: 450, far: 3500 })
  key.shadow.camera.updateProjectionMatrix()
  key.shadow.normalBias = .65
  key.shadow.radius = 5
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  // The sticks and beater move independently. Bake the large occluders
  // once, rather than rendering a separate shadow pass at every beat.
  renderer.shadowMap.autoUpdate = false
  renderer.shadowMap.needsUpdate = true
  const rim = new DirectionalLight(0xbedcff, 1.14)
  rim.position.set(1, .35, .68)
  scene.add(key, key.target, rim)
  return env
}

const az = new Vector3(0, 0, 1)
function stickPose(stick, hand, strokes, time, point, reduced) {
  const i = upperBound(strokes, time)
  const a = strokes[i - 1], b = strokes[i]
  const since = a ? time - a.start : Infinity
  const until = b ? b.start - time : Infinity
  const idle = new Vector3(hand ? 116 : -112, 117, hand ? 819 : 789)
  const gap = since + until
  const smooth = t => t * t * (3 - 2 * t)
  const tip = idle.clone()
  if (!reduced && gap <= .58) {
    const phase = since / gap
    tip.copy(point(a, hand)).lerp(point(b, hand), smooth(phase))
    tip.z += Math.sin(phase * Math.PI) * Math.min(188, 620 * gap) * (.58 + .5 * a.velocity)
  } else if (!reduced && since < .3) {
    const t = since / .3
    tip.copy(point(a, hand)).lerp(idle, smooth(t))
    tip.z += 128 * Math.sin(Math.PI * Math.sqrt(t)) * (.58 + .5 * a.velocity)
  } else if (!reduced && until < .28) {
    const t = until / .28
    tip.lerp(point(b, hand), smooth(1 - t))
    tip.z += 165 * Math.sin(Math.PI * t ** .58) * (.58 + .5 * b.velocity)
  }
  // The right hand crosses the left to reach the hi-hat. Keep the heel
  // above the snare and steer each stick toward the player's side.
  const cross = hand ? clamp(-tip.x / 410, 0, 1) : 0
  const grip = new Vector3((hand ? 237 : -242) + .22 * tip.x, -473, 719 + hand * 35 + cross * 70)
  grip.z = Math.max(grip.z, tip.z - 208)
  stick.position.copy(tip)
  stick.quaternion.setFromUnitVectors(az, tip.sub(grip).normalize())
}

export async function createDrums(host) {
  const canvas = document.createElement('canvas')
  const hits = document.createElement('canvas')
  const ctx = hits.getContext('2d')
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true })
  if (!ctx || !gl) throw new Error('浏览器不支持 WebGL 2')
  const renderer = new WebGLRenderer({ canvas, context: gl, antialias: true, alpha: true })
  const scene = new Scene()
  const camera = new PerspectiveCamera(37, 1, 200, 4600)
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const parts = {}, poses = {}
  let environment, disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    canvas.remove()
    hits.remove()
    environment?.dispose()
    const materials = new Set()
    scene.traverse(obj => {
      obj.geometry?.dispose()
      obj.shadow?.dispose()
      if (obj.material) materials.add(obj.material)
    })
    for (const material of materials) {
      material.map?.dispose()
      material.map?.image?.close?.()
      material.dispose()
    }
    renderer.dispose()
    if (!gl.isContextLost()) renderer.forceContextLoss()
  }
  try {
    const url = new URL('./models/tama.glb', import.meta.url)
    const { scene: kit } = await new GLTFLoader().register(embeddedTextures).loadAsync(url.href)
    scene.add(kit)
    kit.traverse(obj => {
      if (!obj.material) return
      obj.castShadow = !obj.name.startsWith('Stick') && !obj.name.startsWith('Beater')
      obj.receiveShadow = true
      const m = obj.material
      if (obj.name.startsWith('Stick')) {
        // The GLB uses 409 mm 5A sticks. In a hands-free first-person view
        // continue only the handle past the near edge of the frame. Keep
        // the original taper, tip and printed section at their true scale.
        const positions = obj.geometry.attributes.position
        for (let i = 0; i < positions.count; i++) {
          if (positions.getZ(i) < -400) positions.setZ(i, positions.getZ(i) - 1590)
        }
        positions.needsUpdate = true
        obj.frustumCulled = false
      }
      if (m.name === 'Bronze') {
        m.bumpMap = m.map
        m.bumpScale = .42
      }
    })
    for (const name of [...Object.keys(contact), 'StickL', 'StickR', 'Beater']) {
      parts[name] = kit.getObjectByName(name)
      poses[name] = parts[name].rotation.clone()
    }
    environment = studio(renderer, scene)
  } catch (error) {
    dispose()
    throw error
  }
  for (const layer of [canvas, hits]) {
    layer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
    host.append(layer)
  }
  let lastTrack, score, previous, zoom, lastTick, size
  function point(hit, hand) {
    const { id, midi } = hit
    const local = new Vector3(...contact[id])
    if (id === 'Ride' && midi === 53) local.set(-42, -25, -16)
    if (id === 'Snare' && midi === 37) local.set(-99, -129, 9)
    if (hand != null && !cymbals.includes(id)) local.x += hand ? 20 : -12
    return parts[id].localToWorld(local)
  }
  function draw(frame) {
    if (disposed) return
    if (gl.isContextLost()) throw new Error('WebGL 上下文已丢失')
    const { track, time, range, playing } = frame
    const w = host.clientWidth, h = host.clientHeight
    if (!w || !h) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const dimensions = [w, h, dpr].join('|')
    if (lastTrack !== track) {
      score = events(track.notes)
      lastTrack = track
      previous = null
    }
    if (size !== dimensions) {
      size = dimensions
      renderer.setPixelRatio(dpr)
      renderer.setSize(w, h, false)
      hits.width = w * dpr
      hits.height = h * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      previous = null
    }
    const now = performance.now()
    const full = range === 'whole'
    const goal = full ? 1 : 0
    if (zoom == null || reduced.matches) zoom = goal
    else zoom += (goal - zoom) * (1 - Math.exp(-(now - lastTick) / 96))
    if (Math.abs(zoom - goal) < .002) zoom = goal
    lastTick = now
    const signature = [time, playing, zoom].join('/')
    if (previous === signature) return
    previous = signature
    camera.aspect = w / h
    const visible = Math.max(966 + zoom * 379, (1950 + zoom * 97) / camera.aspect)
    camera.position.set(12, -1000 - zoom * 190, 1780 + zoom * 250)
    const target = new Vector3(46, 348, 766 - zoom * 124)
    camera.lookAt(target)
    camera.fov = 360 / Math.PI * Math.atan(.5 * visible / camera.position.distanceTo(target))
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    const accents = []
    for (const [id, notes] of Object.entries(score.hits)) {
      const i = upperBound(notes, time)
      const hit = notes[i - 1]
      const age = hit ? time - hit.start : Infinity
      const strength = hit ? .55 + .45 * hit.velocity : 0
      const obj = parts[id]
      obj.rotation.copy(poses[id])
      if (age < .25) accents.push([hit, age, strength])
      if (id === 'Kick') {
        const dt = Math.min(age, (notes[i]?.start ?? Infinity) - time)
        parts.Beater.rotation.x = poses.Beater.x - (reduced.matches ? 0 : .59 * Math.exp(-dt * 19))
      } else if (cymbals.includes(id)) {
        if (id === 'Hat') {
          // Raise the clutch before an open stroke and close at contact.
          const next = notes[i]
          const openness = n => !n || n.midi === 46 ? 24 : 0
          const release = clamp((age - .14) / .16, 0, 1)
          const rest = hit && hit.midi !== 46 ? release * 15 : 24
          const travel = next ? clamp((next.start - time) / Math.min(.085, next.start - (hit?.start ?? -1)), 0, 1) : 1
          obj.position.z = 845 + (reduced.matches ? openness(hit) : rest * travel + openness(next) * (1 - travel))
        }
        if (!reduced.matches && age < 1.8) {
          const amplitude = strength * (id === 'Hat' ? .025 : .095) * Math.exp(-age * (id === 'Hat' ? 18 : 3.6))
          obj.rotation.x += amplitude * Math.sin(41 * age)
          obj.rotation.y += amplitude * .63 * Math.sin(37 * age)
        }
      }
    }
    stickPose(parts.StickL, 0, score.hands[0], time, point, reduced.matches)
    stickPose(parts.StickR, 1, score.hands[1], time, point, reduced.matches)
    renderer.render(scene, camera)
    ctx.clearRect(0, 0, w, h)
    for (const [hit, age, strength] of accents) {
      const v = point(hit).project(camera)
      const x = (1 + v.x) * w / 2, y = (1 - v.y) * h / 2
      const radius = Math.max(9, h * (39 + age * 221) / visible)
      const tint = hit.id === 'Kick' ? '#8affea' : '#ffd165'
      ctx.save()
      ctx.globalAlpha = (1 - age * 4) * strength
      ctx.translate(x, y)
      ctx.scale(1, .75)
      ctx.shadowBlur = 11
      ctx.shadowColor = tint
      ctx.lineWidth = 2.6
      ctx.strokeStyle = tint
      ctx.fillStyle = tint + '48'
      ctx.beginPath()
      ctx.arc(0, 0, radius, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }
  }
  return { draw, dispose }
}
