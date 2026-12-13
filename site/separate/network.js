// SubRoFormer Base, perceptual SiLU checkpoint. The shape of every dispatch
// is fixed, so reuse pipelines, bind groups and scratch buffers across chunks.
import { BANDS, FRAMES, WIDTH } from './dsp.js'
import { attention, depthwise, matmul, norm, patch, responseNorm } from './kernels.js'

const ROWS = BANDS * FRAMES
const PATCHES = ROWS / 4
const BYTES = ROWS * WIDTH * 4

export async function localDevice() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (!adapter || adapter.info?.isFallbackAdapter) {
    throw new Error('无法使用显卡，请查看使用帮助。')
  }
  return adapter.requestDevice()
}

export class Network {
  constructor(device, weight) {
    this.device = device
    this.steps = []
    this.pipelines = new Map()
    this.weight = weight
    device.pushErrorScope('validation')
    device.pushErrorScope('out-of-memory')
    this.skip = this.buffer(ROWS * WIDTH)
    this.hidden = this.buffer(PATCHES * 576)
    this.normal = this.buffer(ROWS * WIDTH * 2)
    this.work = this.buffer(PATCHES * 576 * 3)
    this.readback = device.createBuffer({ size: BYTES * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    this.rope = this.buffer(weight('rope.w').subarray(0, BANDS * 32))

    this.outer('pre_blocks.0', this.skip)
    this.dispatch(patch(false), [this.skip, this.normal], PATCHES)
    this.projectPatches(false)
    for (let i = 0; i < 12; i++) {
      this.transformer('blocks.' + i + '.time_block', this.hidden, 576, true)
      this.transformer('blocks.' + i + '.freq_block', this.hidden, 576, false)
    }
    this.projectPatches(true)
    this.dispatch(patch(true), [this.normal, this.hidden], PATCHES)
    for (const [side, src] of [['dec', this.hidden], ['enc', this.skip]]) {
      this.dispatch(norm(WIDTH, side), [src, this.param('fusion.norm_' + side + '.scale'), this.normal], ROWS)
    }
    this.splitGate('fusion.proj_in', 256, 256)
    this.linear('fusion.proj_out', this.work, this.hidden, ROWS, 256, WIDTH, 'residual')
    this.outer('post_blocks.0', this.hidden)
    for (let i = 0; i < 4; i++) {
      this.linear('stem_mask_heads.' + i, this.hidden, this.work, ROWS, WIDTH, WIDTH)
      this.steps.push({ copy: i })
    }
    // Do not keep a reference to the original 198 MiB safetensors buffer.
    this.weight = null
  }

  buffer(data) {
    const upload = typeof data !== 'number'
    const buffer = this.device.createBuffer({
      size: upload ? data.byteLength : data * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      mappedAtCreation: upload
    })
    if (upload) {
      new Float32Array(buffer.getMappedRange()).set(data)
      buffer.unmap()
    }
    return buffer
  }

  param(name) {
    return this.buffer(this.weight(name))
  }

  dispatch(code, buffers, ...grid) {
    if (!this.pipelines.has(code)) {
      const module = this.device.createShaderModule({ code })
      const promise = this.device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      this.pipelines.set(code, promise)
    }
    this.steps.push({ pending: this.pipelines.get(code), buffers, grid })
  }

  async ready() {
    await Promise.all(this.steps.map(async step => {
      if (!step.pending) return
      step.pipeline = await step.pending
      step.bind = this.device.createBindGroup({
        layout: step.pipeline.getBindGroupLayout(0),
        entries: step.buffers.map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    }))
    if (await this.device.popErrorScope()) throw new Error('显存不足，请关闭其他程序后重试。')
    const invalid = await this.device.popErrorScope()
    if (invalid) throw new Error(invalid.message)
  }

  // Store weights as [in, out] and pad the outer blocks' 341 gated channels
  // with zeros so every projection consists of whole workgroup tiles.
  linear(name, src, dst, rows, input, output, mode = 'write', half = 0) {
    const k = Math.ceil(input / 64) * 64
    const n = Math.ceil(output / 64) * 64
    const w = this.weight(name + '.weight')
    const b = this.weight(name + '.bias')
    const matrix = new Float32Array(k * n)
    const bias = new Float32Array(n)
    for (let col = 0; col < output; col++) {
      const from = (half * output + col) * input
      for (let i = 0; i < input; i++) matrix[i * n + col] = w[from + i]
      bias[col] = b[half * output + col]
    }
    this.dispatch(matmul(k, n, mode), [src, this.buffer(matrix), this.buffer(bias), dst], n / 64, rows / 64)
  }

  splitGate(name, input, output) {
    this.linear(name, this.normal, this.work, ROWS, input, output)
    this.linear(name, this.normal, this.work, ROWS, input, output, 'gate', 1)
  }

  // Stride and kernel are both [4, 1]. Reorder [576,128,4,1] as a
  // projection over four consecutive spectral frames, or its transpose.
  projectPatches(up) {
    const name = up ? 'up' : 'down'
    const w = this.weight(name + '.weight')
    const matrix = new Float32Array(w.length)
    const bias = this.weight(name + '.bias')
    for (let d = 0; d < 576; d++) {
      for (let i = 0; i < 512; i++) {
        const index = d * 512 + (i % WIDTH) * 4 + Math.floor(i / WIDTH)
        matrix[up ? d * 512 + i : i * 576 + d] = w[index]
      }
    }
    const [src, dst, k, n] = up ? [this.hidden, this.normal, 576, 512] : [this.normal, this.hidden, 512, 576]
    this.dispatch(matmul(k, n, 'write'), [src, this.buffer(matrix), this.buffer(up ? repeatFour(bias) : bias), dst],
      n / 64, PATCHES / 64)
  }

  outer(prefix, x) {
    const name = prefix + '.time_block'
    const get = key => this.param(name + '.' + key)
    this.dispatch(depthwise, [x, get('pwconv.weight'), get('pwconv.bias'), this.work], ROWS)
    this.dispatch(norm(WIDTH), [this.work, get('norm.scale'), this.normal], ROWS)
    this.splitGate(name + '.proj', WIDTH, 341)
    this.dispatch(responseNorm, [this.work, get('grn.gamma'), get('grn.beta')], BANDS)
    this.linear(name + '.proj_out', this.work, x, ROWS, 341, WIDTH, 'residual')
    this.transformer(prefix + '.freq_block', x, WIDTH, false)
  }

  transformer(prefix, x, dim, time) {
    const rows = dim === WIDTH ? ROWS : PATCHES
    const frames = rows / BANDS
    const ffn = dim === WIDTH ? 341 : 1536
    const name = prefix + '.'
    const normalize = key => this.dispatch(norm(dim), [x, this.param(name + key + '.scale'), this.normal], rows)
    normalize('norm1')
    this.linear(name + 'attn.qkv_linear', this.normal, this.work, rows, dim, dim * 3)
    const scale = new Float32Array(dim * 2)
    scale.set(this.weight(name + 'attn.norm_q.scale'))
    scale.set(this.weight(name + 'attn.norm_k.scale'), dim)
    this.dispatch(norm(dim, time ? 'time' : 'freq'), [this.work, this.buffer(scale), this.rope], rows, 2)
    this.dispatch(attention(dim, time), [this.work, this.normal],
      Math.ceil((time ? frames : BANDS) / 16), time ? BANDS : frames, dim / 32)
    this.linear(name + 'attn.proj', this.normal, x, rows, dim, dim, 'residual')
    normalize('norm2')
    this.linear(name + 'ffn.gate_proj', this.normal, this.work, rows, dim, ffn)
    this.linear(name + 'ffn.up_proj', this.normal, this.work, rows, dim, ffn, 'gate')
    this.linear(name + 'ffn.down_proj', this.work, x, rows, ffn, dim, 'residual')
  }

  async predict(features) {
    const { device, readback } = this
    device.queue.writeBuffer(this.skip, 0, features)
    let index = 0
    while (index < this.steps.length) {
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      // Bound command batch size even on integrated GPUs.
      for (let i = 0; i < 12 && index < this.steps.length && this.steps[index].copy == null; i++) {
        const { pipeline, bind, grid } = this.steps[index++]
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, bind)
        pass.dispatchWorkgroups(...grid)
      }
      pass.end()
      if (this.steps[index]?.copy != null) {
        encoder.copyBufferToBuffer(this.work, 0, readback, this.steps[index++].copy * BYTES, BYTES)
      }
      device.queue.submit([encoder.finish()])
    }
    await readback.mapAsync(GPUMapMode.READ)
    const masks = new Float32Array(readback.getMappedRange()).slice()
    readback.unmap()
    return masks
  }
}

function repeatFour(bias) {
  const data = new Float32Array(bias.length * 4)
  for (let i = 0; i < 4; i++) data.set(bias, i * bias.length)
  return data
}
