// Mixed-radix complex FFT for the exact 48 kHz window and its decimated
// filter banks. Plans own their scratch space. Results live until the next run.
export class FFT {
  constructor(size) {
    this.size = size
    this.real = new Float64Array(size)
    this.imag = new Float64Array(size)
    this.order = new Uint32Array(size)
    this.stages = []
    let width = 1
    while (width < size) {
      const radix = [5, 3, 2].find(r => size % (width * r) === 0)
      if (!radix) throw new Error('Unsupported FFT length')
      const block = width * radix
      // The odd-radix stages are small. Fold each local DFT and its twiddles
      // into one table. The large power-of-two tail uses butterflies.
      const n = radix === 2 ? width : block * radix
      const cos = new Float64Array(n)
      const sin = new Float64Array(n)
      for (let i = 0; i < n; i++) {
        const bin = radix === 2 ? i : Math.floor(i / radix) * (i % radix)
        const phase = -2 * Math.PI * bin / block
        cos[i] = Math.cos(phase)
        sin[i] = Math.sin(phase)
      }
      for (let i = 0; i < size; i++) this.order[i] += (Math.floor(i / width) % radix) * (size / block)
      this.stages.push({ width, block, radix, cos, sin })
      width = block
    }
  }

  run(input, imaginary, inverse = false) {
    const { size, order, real, imag } = this
    const scale = inverse ? 1 / size : 1
    for (let i = 0; i < size; i++) {
      const j = order[i]
      real[i] = input[j] * scale
      imag[i] = imaginary ? imaginary[j] * (inverse ? -scale : scale) : 0
    }
    const re = new Float64Array(5)
    const im = new Float64Array(5)
    for (const { width, block, radix, cos, sin } of this.stages) {
      if (radix === 2) {
        for (let base = 0; base < size; base += block) {
          for (let j = 0; j < width; j++) {
            const a = base + j, b = a + width
            const x = real[b] * cos[j] - imag[b] * sin[j]
            const y = real[b] * sin[j] + imag[b] * cos[j]
            real[b] = real[a] - x
            imag[b] = imag[a] - y
            real[a] += x
            imag[a] += y
          }
        }
        continue
      }
      for (let base = 0; base < size; base += block) {
        for (let j = 0; j < width; j++) {
          for (let k = 0; k < radix; k++) {
            re[k] = real[base + j + k * width]
            im[k] = imag[base + j + k * width]
          }
          for (let bin = j; bin < block; bin += width) {
            let x = re[0], y = im[0]
            for (let k = 1; k < radix; k++) {
              const t = bin * radix + k
              x += re[k] * cos[t] - im[k] * sin[t]
              y += re[k] * sin[t] + im[k] * cos[t]
            }
            real[base + bin] = x
            imag[base + bin] = y
          }
        }
      }
    }
    if (inverse) for (let i = 0; i < size; i++) imag[i] = -imag[i]
    return this
  }
}
