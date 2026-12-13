// The bundled SONiVOX SF2 has one instrument per preset, mono PCM samples
// and disjoint key ranges. Decode those tables once per audio context.
function readBank(context, data) {
  const view = new DataView(data)
  const word = p => view.getUint16(p, true)
  const dword = p => view.getUint32(p, true)
  const chunks = {}
  for (let p = 12; p + 8 <= data.byteLength;) {
    const tag = String.fromCharCode(...new Uint8Array(data, p, 4))
    const size = dword(p + 4)
    chunks[tag] = p + 8
    p += tag === 'LIST' ? 12 : 8 + size + (size & 1)
  }
  const { smpl, shdr, phdr, inst, ibag, igen } = chunks
  if (!smpl || !shdr || !phdr || !inst || !ibag || !igen) throw new Error('Invalid SONiVOX soundfont')

  const samples = new Map()
  function sample(id) {
    if (samples.has(id)) return samples.get(id)
    const p = shdr + id * 46 + 20
    const start = dword(p)
    const rate = dword(p + 16)
    const buffer = context.createBuffer(1, dword(p + 4) - start, rate)
    const wave = buffer.getChannelData(0)
    for (let i = 0; i < wave.length; i++) wave[i] = view.getInt16(smpl + 2 * (start + i), true) / 32768
    const result = {
      buffer, pitch: view.getUint8(p + 20), correction: view.getInt8(p + 21),
      loopStart: (dword(p + 8) - start) / rate, loopEnd: (dword(p + 12) - start) / rate,
    }
    samples.set(id, result)
    return result
  }

  const bank = []
  const firstZone = i => word(inst + 22 * i + 20)
  const firstGenerator = z => igen + word(ibag + z * 4) * 4
  // Presets and instruments are in the same order in this bank.
  for (let i = 0; i < (dword(inst - 4) / 22) - 1; i++) {
    const p = phdr + i * 38 + 20
    const keys = bank[word(p + 2) + word(p)] = new Array(128)
    let global = {}
    for (let z = firstZone(i); z < firstZone(i + 1); z++) {
      const g = { ...global }
      for (let j = firstGenerator(z); j < firstGenerator(z + 1); j += 4) {
        g[word(j)] = view.getInt16(j + 2, true)
      }
      if (g[53] == null) {
        global = g
        continue
      }
      // SF2 generator numbers: 43 key range, 53 sample ID, 58 root override,
      // 52 fine tune (cents), 54 loop mode. Envelope times are in timecents.
      const s = sample(g[53])
      const zone = {
        ...s, root: g[58] ?? s.pitch, cents: s.correction + (g[52] ?? 0), loop: !!g[54],
        attack: Math.min(.25, 2 ** ((g[34] ?? -12000) / 1200)), hold: 2 ** ((g[35] ?? -12000) / 1200),
        decay: 2 ** ((g[36] ?? -12000) / 1200), sustain: 10 ** (-(g[37] ?? 0) / 200),
        attenuation: g[48] ?? 0,
      }
      keys.fill(zone, g[43] & 255, (g[43] >> 8) + 1)
    }
  }
  return bank
}

export async function loadBacking(context) {
  const response = await fetch(new URL('./vendor/sonivox.sf2', import.meta.url))
  if (!response.ok) throw new Error('Cannot load SONiVOX soundfont')
  const bank = readBank(context, await response.arrayBuffer())
  return function play(note, destination, when, length, offset = 0) {
    const { midi, velocity, program, percussion } = note
    const keys = percussion ? bank[128 + program] ?? bank[128] : bank[program]
    const zone = keys?.[Math.round(midi)]
    if (!zone || !(velocity > 0 && length > 0)) return null
    const rate = 2 ** ((midi - zone.root + zone.cents / 100) / 12)
    const { buffer, loop, loopStart, loopEnd } = zone
    let position = offset * rate
    if (loop && position >= loopEnd) position = loopStart + (position - loopStart) % (loopEnd - loopStart)
    if (!loop && position >= buffer.duration) return null

    const source = context.createBufferSource()
    Object.assign(source, { buffer, loop, loopStart, loopEnd })
    source.playbackRate.value = rate
    // Keep the sample's attack and decay independent of note-off automation
    // so changing speed during a slow attack preserves the original curve.
    const dynamics = context.createGain()
    const envelope = context.createGain()
    source.connect(dynamics).connect(envelope).connect(destination)
    // Soften the bank's level differences to keep the selected guitar audible.
    const scale = percussion ? .32 : .23
    const peak = scale * velocity * 10 ** (-Math.max(0, zone.attenuation) / 800)
    const attack = Math.max(.001, zone.attack - offset)
    const decayStart = zone.attack + zone.hold - offset
    const tau = zone.decay / 11.5 // SF2 decay time corresponds to 100 dB.
    const level = peak * (zone.sustain + (1 - zone.sustain) * Math.exp(Math.min(0, decayStart) / tau))
    const { gain } = dynamics
    gain.setValueAtTime(0, when)
    gain.linearRampToValueAtTime(level, when + attack)
    const decayAt = when + Math.max(attack, decayStart)
    gain.setTargetAtTime(peak * zone.sustain, decayAt, tau)
    source.start(when, position)

    const voice = { source, envelope }
    const sampleEnd = loop ? Infinity : when + (buffer.duration - position) / rate
    let release
    function retime(endAt) {
      if (release != null) envelope.gain.cancelScheduledValues(release)
      release = Math.max(when, Math.min(endAt, sampleEnd - .002))
      envelope.gain.setTargetAtTime(0, release, release < endAt ? .0004 : .007)
      source.stop(release + .05)
    }
    if (percussion) {
      // Let one-shots finish even for very short drum notation. Looped drums
      // (e.g. cymbals) decay according to the kit, independent of tempo.
      retime(loop ? when + Math.max(.01, decayStart + zone.decay) : sampleEnd)
    } else {
      voice.retime = retime
      retime(when + length)
    }
    return voice
  }
}
