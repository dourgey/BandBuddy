// WGSL kernels for the fixed Base checkpoint. Activations are time-major,
// then band, then channel. The only padded hidden dimension is 341 -> 384.
import { BANDS, FRAMES } from './dsp.js'

// A workgroup multiplies 64 rows by 64 columns, loading 16 channels at a
// time into shared memory. Each lane keeps a 4 × 4 tile of FP32 accumulators.
export function matmul(input, output, mode) {
  const store = {
    write: 'dst[p] = y;',
    residual: 'dst[p] += y;',
    gate: 'let g = dst[p]; dst[p] = y * g / (1.0 + exp(-g));'
  }[mode]
  return `
@group(0) @binding(0) var<storage, read> src: array<vec4f>;
@group(0) @binding(1) var<storage, read> weight: array<vec4f>;
@group(0) @binding(2) var<storage, read> bias: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> dst: array<vec4f>;
var<workgroup> left: array<vec4f, 256>;
var<workgroup> right: array<vec4f, 256>;
const I = ${input / 4}u;
const O = ${output / 4}u;
@compute @workgroup_size(16, 16)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) lane: vec3u,
        @builtin(local_invocation_index) id: u32) {
  let row = group.y * 64u;
  let col = group.x * 16u + lane.x;
  var sums: array<vec4f, 4>;
  for (var k = 0u; k < I; k += 4u) {
    left[id] = src[(row + id / 4u) * I + k + id % 4u];
    right[id] = weight[(k * 4u + lane.y) * O + col];
    workgroupBarrier();
    for (var i = 0u; i < 4u; i++) {
      let b0 = right[i * 64u + lane.x];
      let b1 = right[i * 64u + lane.x + 16u];
      let b2 = right[i * 64u + lane.x + 32u];
      let b3 = right[i * 64u + lane.x + 48u];
      for (var r = 0u; r < 4u; r++) {
        let a = left[(lane.y + 16u * r) * 4u + i];
        sums[r] += a.x * b0 + a.y * b1 + a.z * b2 + a.w * b3;
      }
    }
    workgroupBarrier();
  }
  for (var r = 0u; r < 4u; r++) {
    let p = (row + lane.y + 16u * r) * O + col;
    let y = sums[r] + bias[col];
    ${store}
  }
}`
}

function reduction(size) {
  return `
  partial[lane] = total;
  workgroupBarrier();
  for (var step = ${size / 2}u; step > 0u; step >>= 1u) {
    if (lane < step) { partial[lane] += partial[lane + step]; }
    workgroupBarrier();
  }`
}

// Q and K each have a learned RMS scale over the full channel dimension.
// Apply RoPE after normalizing, in adjacent pairs within 32-element heads.
export function norm(dim, kind = 'plain') {
  const rope = kind === 'time' || kind === 'freq'
  const fusion = kind === 'dec' || kind === 'enc'
  return `
const D = ${dim / 2}u;
@group(0) @binding(0) var<storage, read${rope ? '_write' : ''}> x: array<vec2f>;
@group(0) @binding(1) var<storage, read> scale: array<vec2f>;
${rope ? '@group(0) @binding(2) var<storage, read> rope: array<vec2f>;' :
         '@group(0) @binding(2) var<storage, read_write> y: array<vec2f>;'}
var<workgroup> partial: array<f32, 32>;
@compute @workgroup_size(32)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let row = group.x;
  let start = ${rope ? '(row * 3u + group.y)' : 'row'} * D;
  var total = 0.0;
  for (var i = lane; i < D; i += 32u) {
    let value = x[start + i];
    total += dot(value, value);
  }
  ${reduction(32)}
  let ms = partial[0] / ${dim}.0;
  let inv = ${fusion ? '1.0 / (sqrt(ms) + 1e-8)' : 'inverseSqrt(ms + 1e-6)'};
  for (var i = lane; i < D; i += 32u) {
    let v = x[start + i] * inv * scale[${rope ? 'group.y * D + ' : ''}i];
    ${rope ? `
    let pos = row ${kind === 'time' ? '/' : '%'} ${BANDS}u;
    let w = rope[pos * 16u + i % 16u];
    x[start + i] = vec2f(w.x * v.x - w.y * v.y, w.x * v.y + w.y * v.x);`
    : `y[row * ${fusion ? 2 : 1}u * D + ${kind === 'enc' ? 'D + ' : ''}i] = v;`}
  }
}`
}

// 16 queries per group, 8 lanes per query. Keep softmax scores in shared
// memory and sum over V directly, without a global attention matrix.
export function attention(dim, time) {
  const length = time ? FRAMES / 4 : BANDS
  return `
const D = ${dim / 4}u;
const L = ${length}u;
const S = ${time ? BANDS : 1}u;
@group(0) @binding(0) var<storage, read> qkv: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> out: array<vec4f>;
var<workgroup> scores: array<f32, ${length * 16}>;
var<workgroup> parts: array<f32, 128>;
@compute @workgroup_size(8, 16)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) lid: vec3u,
        @builtin(local_invocation_index) id: u32) {
  let head = group.z * 8u;
  let base = group.y * ${time ? 1 : BANDS}u;
  let query = group.x * 16u + lid.y;
  let row = base + min(query, L - 1u) * S;
  let qs = row * 3u * D + head;
  let offset = lid.y * L;
  var peak = -1e30;
  for (var k = lid.x; k < L; k += 8u) {
    let ks = (base + k * S) * 3u * D + D + head;
    var score = 0.0;
    for (var i = 0u; i < 8u; i++) {
      score += dot(qkv[qs + i], qkv[ks + i]);
    }
    let scaled = score * 0.1767766952966369;
    scores[offset + k] = scaled;
    peak = max(peak, scaled);
  }
  parts[id] = peak;
  workgroupBarrier();
  for (var i = 0u; i < 8u; i++) { peak = max(peak, parts[lid.y * 8u + i]); }
  workgroupBarrier();
  var total = 0.0;
  for (var k = lid.x; k < L; k += 8u) {
    let value = exp(scores[offset + k] - peak);
    scores[offset + k] = value;
    total += value;
  }
  parts[id] = total;
  workgroupBarrier();
  var sum = 0.0;
  for (var i = 0u; i < 8u; i++) { sum += parts[lid.y * 8u + i]; }
  var value = vec4f(0.0);
  for (var k = 0u; k < L; k++) {
    let vs = (base + k * S) * 3u * D + 2u * D + head;
    value += scores[offset + k] * qkv[vs + lid.x];
  }
  if (query < L) { out[row * D + head + lid.x] = value / sum; }
}`
}

export const depthwise = `
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read> w: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) d: u32) {
  let t = i32(group.x / ${BANDS}u);
  let p = i32(group.x * 128u + d);
  var y = bias[d];
  for (var j = -3; j <= 3; j++) {
    if (t + j >= 0 && t + j < ${FRAMES}) {
      y += src[p + j * ${BANDS * 128}] * w[7u * d + u32(j + 3)];
    }
  }
  out[p] = y;
}`

export const responseNorm = `
@group(0) @binding(0) var<storage, read_write> x: array<f32>;
@group(0) @binding(1) var<storage, read> gamma: array<f32>;
@group(0) @binding(2) var<storage, read> beta: array<f32>;
var<workgroup> partial: array<f32, 128>;
var<workgroup> lengths: array<f32, 384>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  var total = 0.0;
  for (var d = lane; d < 341u; d += 128u) {
    var ss = 0.0;
    for (var t = 0u; t < ${FRAMES}u; t++) {
      let v = x[(t * ${BANDS}u + group.x) * 384u + d];
      ss += v * v;
    }
    lengths[d] = sqrt(ss);
    total += lengths[d];
  }
  ${reduction(128)}
  let avg = partial[0] / 341.0 + 1e-6;
  for (var d = lane; d < 341u; d += 128u) {
    let factor = 1.0 + gamma[d] * lengths[d] / avg;
    for (var t = 0u; t < ${FRAMES}u; t++) {
      let p = (t * ${BANDS}u + group.x) * 384u + d;
      x[p] = x[p] * factor + beta[d];
    }
  }
}`

export function patch(unpack) {
  return `
@group(0) @binding(0) var<storage, read> src: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4f>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let frame = group.x / ${BANDS}u * 4u + lane / 32u;
  let band = group.x % ${BANDS}u;
  let a = (frame * ${BANDS}u + band) * 32u + lane % 32u;
  let b = group.x * 128u + lane;
  ${unpack ? 'dst[a] = src[b];' : 'dst[b] = src[a];'}
}`
}
