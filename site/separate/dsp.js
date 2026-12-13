import { FFT } from './fft.js'

export const RATE = 48000
export const WINDOW = RATE * 2
export const BANDS = 128
export const FRAMES = 204 // 201 centred STFT frames padded to a multiple of four.
export const WIDTH = 128 // 2 channels × 32 complex bins
const STRIDE = 60
const SAMPLES = WINDOW / STRIDE
const SIZE = WINDOW + 48000 // linear convolution, including the entire FIR
const LOW = SIZE / STRIDE
const N = 32, HOP = 8
const hann = Float64Array.from({ length: N }, (_, i) => (1 - Math.cos(2 * Math.PI * i / N)) / 2)
const ola = new Float64Array(SAMPLES)
for (let t = 0; t <= SAMPLES; t += HOP) {
  for (let j = 0; j < N; j++) {
    const i = t + j - N / 2
    if (i >= 0 && i < SAMPLES) ola[i] += hann[j] ** 2
  }
}

function complex(length) {
  return [new Float64Array(length), new Float64Array(length)]
}

// The checkpoint's FIRs are even about their midpoints. Zero-centre them
// before transforming, so their frequency responses are purely real.
function centre(input, output) {
  const half = input.length / 2
  output.set(input.subarray(half))
  output.set(input.subarray(0, half), SIZE - half)
}

export class SubbandDSP {
  constructor(weight) {
    this.audio = new FFT(WINDOW)
    this.full = new FFT(SIZE)
    this.band = new FFT(LOW)
    this.frame = new FFT(N)
    this.filters = []
    const fir = weight('sb_filter.w')
    const up = weight('sb_filter.up')
    const centres = weight('sb_filter.f_center')
    const [a, b] = complex(SIZE)

    // Pack pairs of even real analysis filters into one complex FFT.
    for (let k = 0; k < BANDS; k += 2) {
      centre(fir.subarray(k * RATE, (k + 1) * RATE), a)
      centre(fir.subarray((k + 1) * RATE, (k + 2) * RATE), b)
      const { real, imag } = this.full.run(a, b)
      this.filters.push(new Float32Array(real), new Float32Array(imag))
    }

    // Moving the synthesis modulation before interpolation lets all 128
    // bands share ONE output IFFT per channel. Modulate the FIR too. Bands
    // differing by an integer number of bins share a shifted response.
    this.osc = []
    this.up = []
    const responses = new Map()
    for (const hz of centres) {
      const step = Math.round(hz * 2 ** 32 / RATE) * (2 * Math.PI / 2 ** 32)
      const [cos, sin] = complex(SAMPLES)
      for (let i = 0; i < SAMPLES; i++) {
        cos[i] = Math.cos(i * STRIDE * step)
        sin[i] = Math.sin(i * STRIDE * step)
      }
      this.osc.push([cos, sin])
      const bin = hz * SIZE / RATE
      const fraction = bin - Math.floor(bin)
      if (!responses.has(fraction)) {
        a.fill(0)
        b.fill(0)
        for (let j = 0; j < up.length; j++) {
          const i = j - up.length / 2
          const phase = 2 * Math.PI * i * fraction / SIZE
          a[(SIZE + i) % SIZE] = up[j] * Math.cos(phase) * STRIDE
          b[(SIZE + i) % SIZE] = up[j] * Math.sin(phase) * STRIDE
        }
        const response = new Float32Array(2 * SIZE)
        response.set(this.full.run(a, b).real)
        response.set(response.subarray(0, SIZE), SIZE)
        responses.set(fraction, response)
      }
      const offset = SIZE - Math.floor(bin)
      this.up.push(responses.get(fraction).subarray(offset, offset + SIZE))
    }
  }

  analyse(channels) {
    const features = new Float32Array(FRAMES * BANDS * WIDTH)
    const [x, y] = complex(SIZE)
    const [re, im] = complex(LOW)
    const [a, b] = complex(N)
    for (let c = 0; c < 2; c++) {
      // Analytic signal: keep DC and Nyquist, double the positive bins.
      const spectrum = this.audio.run(channels[c])
      for (let i = 0; i <= WINDOW / 2; i++) {
        const scale = i === 0 || i === WINDOW / 2 ? 1 : 2
        x[i] = spectrum.real[i] * scale
        y[i] = spectrum.imag[i] * scale
      }
      x.fill(0, WINDOW / 2 + 1)
      y.fill(0, WINDOW / 2 + 1)
      const analytic = this.audio.run(x, y, true)
      x.set(analytic.real)
      y.set(analytic.imag)
      const { real, imag } = this.full.run(x, y)
      for (let k = 0; k < BANDS; k++) {
        // Fold the filtered spectrum instead of creating full-rate subbands.
        const filter = this.filters[k]
        re.fill(0)
        im.fill(0)
        for (let base = 0; base < SIZE; base += LOW) {
          for (let j = 0; j < LOW; j++) {
            re[j] += real[base + j] * filter[base + j]
            im[j] += imag[base + j] * filter[base + j]
          }
        }
        const sub = this.band.run(re, im, true)
        const [cos, sin] = this.osc[k]
        for (let i = 0; i < SAMPLES; i++) {
          re[i] = (sub.real[i] * cos[i] + sub.imag[i] * sin[i]) / STRIDE
          im[i] = (sub.imag[i] * cos[i] - sub.real[i] * sin[i]) / STRIDE
        }
        for (let t = 0; t <= SAMPLES; t += HOP) {
          for (let j = 0; j < N; j++) {
            const index = Math.abs(t + j - N / 2)
            const i = index < SAMPLES ? index : 2 * SAMPLES - 2 - index
            a[j] = re[i] * hann[j]
            b[j] = im[i] * hann[j]
          }
          const fft = this.frame.run(a, b)
          const p = (t / HOP * BANDS + k) * WIDTH + c * N * 2
          for (let j = 0; j < N; j++) {
            features[p + j * 2] = fft.real[j] / Math.sqrt(N)
            features[p + j * 2 + 1] = fft.imag[j] / Math.sqrt(N)
          }
        }
      }
    }
    return features
  }

  synthesise(features, mask) {
    const [re, im] = complex(LOW)
    const [a, b] = complex(N)
    const channels = []
    for (let c = 0; c < 2; c++) {
      const [x, y] = complex(SIZE)
      for (let k = 0; k < BANDS; k++) {
        re.fill(0)
        im.fill(0)
        for (let t = 0; t <= SAMPLES; t += HOP) {
          const p = (t / HOP * BANDS + k) * WIDTH + c * N * 2
          for (let j = 0; j < N; j++) {
            const i = p + 2 * j
            a[j] = features[i] * mask[i] - features[i + 1] * mask[i + 1]
            b[j] = features[i] * mask[i + 1] + features[i + 1] * mask[i]
          }
          const fft = this.frame.run(a, b, true)
          for (let j = 0; j < N; j++) {
            const i = t + j - N / 2
            if (i < 0 || i >= SAMPLES) continue
            re[i] += fft.real[j] * hann[j]
            im[i] += fft.imag[j] * hann[j]
          }
        }
        const [cos, sin] = this.osc[k]
        for (let i = 0; i < SAMPLES; i++) {
          const r = re[i], v = im[i]
          re[i] = (r * cos[i] - v * sin[i]) * Math.sqrt(N) / ola[i]
          im[i] = (v * cos[i] + r * sin[i]) * Math.sqrt(N) / ola[i]
        }
        const { real, imag } = this.band.run(re, im)
        const filter = this.up[k]
        for (let base = 0; base < SIZE; base += LOW) {
          for (let j = 0; j < LOW; j++) {
            x[base + j] += real[j] * filter[base + j]
            y[base + j] += imag[j] * filter[base + j]
          }
        }
      }
      channels.push(new Float32Array(this.full.run(x, y, true).real.subarray(0, WINDOW)))
    }
    return channels
  }
}
