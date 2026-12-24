#pragma once
#include "stem-mixer.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <string>
#include <nlohmann/json.hpp>

namespace bb::realtime {
using Json = nlohmann::json;
constexpr unsigned capacity = 96000;
struct Frame { float left = 0, right = 0; double time = 0; };
struct StemFrame {
  std::array<float, StemMixer::samplesPerFrame> stems{};
  double time = 0;
  std::array<float, StemMixer::channels> original{};
};
template <class Sample>
struct Ring {
  std::array<Sample, capacity> frames{};
  std::atomic<uint64_t> read{0}, write{0};
  unsigned size() const {
    const auto r = read.load(std::memory_order_acquire);
    return static_cast<unsigned>(std::min<uint64_t>(capacity, write.load(std::memory_order_acquire) - r));
  }
  bool push(const Sample& frame) {
    const auto w = write.load(std::memory_order_relaxed);
    if (w - read.load(std::memory_order_acquire) >= capacity) return false;
    frames[w % capacity] = frame; write.store(w + 1, std::memory_order_release); return true;
  }
  template <class Copy>
  unsigned pushBatch(unsigned count, Copy copy) {
    const auto w = write.load(std::memory_order_relaxed);
    const auto used = w - read.load(std::memory_order_acquire);
    const auto maximum = std::min(count, capacity - static_cast<unsigned>(used));
    unsigned n = 0;
    for (; n < maximum && copy(n, frames[(w + n) % capacity]); ++n) {}
    write.store(w + n, std::memory_order_release);
    return n;
  }
  bool pop(Sample& frame) {
    const auto r = read.load(std::memory_order_relaxed);
    if (r == write.load(std::memory_order_acquire)) return false;
    frame = frames[r % capacity]; read.store(r + 1, std::memory_order_release); return true;
  }
  uint64_t discard(uint64_t count) {
    const auto r = read.load(std::memory_order_relaxed);
    const auto n = std::min(count, write.load(std::memory_order_acquire) - r);
    if (n) read.store(r + n, std::memory_order_release);
    return n;
  }
};
double clockSeconds();
struct OutputClock {
  double submittedFrames = 0;
  bool starving = false;

  bool observe(double playedFrames, unsigned padding, bool started) {
    // The endpoint can have zero padding at a normal packet boundary. A
    // gap also needs the playback cursor to have passed submitted audio.
    const bool gap = started && padding == 0 && playedFrames > submittedFrames + 1;
    const bool entered = gap && !starving;
    starving = gap;
    submittedFrames = std::max(submittedFrames, playedFrames);
    return entered;
  }
};
struct Engine {
  Ring<Frame> input;
  Ring<StemFrame> output;
  StemMixer mixer;
  double reserveSeconds = .04;
  unsigned rate = 48000;
  std::atomic<bool> stop{false}, opened{false}, failed{false};
  std::atomic<unsigned> drops{0}, underruns{0}, deviceUnderruns{0}, overflows{0}, clockErrors{0};
  std::atomic<uint64_t> captured{0}, rendered{0}, generated{0}, lateFrames{0};
  std::atomic<double> latency{0}, maxLatency{0};
  std::string error;
  bool started = false, starving = false;
  uint64_t missed = 0, starvationFrames = 0;
  double readyAt = 0;
  float envelope = 0;
  Frame previous, tail;
  void capture(float l, float r, double time) {
    if (!std::isfinite(l)) l = 0;
    if (!std::isfinite(r)) r = 0;
    if (!input.push({l, r, time})) ++drops;
    ++captured;
  }
  // Run on the inference producer. Map both paths and the capture clock
  // through the same fractional cursor when the device clocks drift.
  unsigned writeMix(const float* stems, const float* source, const double* times,
                    unsigned sourceCount, unsigned count) {
    if (!count || !sourceCount || count > capacity || sourceCount > capacity) return 0;
    const double scale = double(sourceCount - 1) / std::max(1u, count - 1);
    const auto written = output.pushBatch(count, [&](unsigned n, StemFrame& frame) {
      const double position = std::min(n * scale, double(sourceCount - 1));
      const auto a = static_cast<unsigned>(position);
      const auto b = std::min(a + 1, sourceCount - 1);
      const auto fraction = static_cast<float>(position - a);
      const auto copy = [&](const float* samples, auto& dest) {
        const auto* start = samples + a * dest.size();
        if (fraction == 0) std::copy_n(start, dest.size(), dest.begin());
        else for (unsigned i = 0; i < dest.size(); ++i)
          dest[i] = std::lerp(start[i], samples[b * dest.size() + i], fraction);
      };
      frame.time = std::lerp(times[a], times[b], position - a);
      copy(stems, frame.stems);
      copy(source, frame.original);
      const auto finite = [](float v) { return std::isfinite(v); };
      return std::isfinite(frame.time) && std::all_of(frame.stems.begin(), frame.stems.end(), finite)
        && std::all_of(frame.original.begin(), frame.original.end(), finite);
    });
    if (written != count) ++overflows;
    return written;
  }
  Frame render(double time, bool timestampValid = true) {
    // Delay presentation from the first queued hop to reserve time for inference jitter.
    if (!started && !readyAt && output.size()) readyAt = time + reserveSeconds;
    if (!started && readyAt && time >= readyAt) started = true;
    // A missing frame already spent its slot on the device timeline. Drop
    // late results by cursor, never by scanning a backlog on the callback.
    if (missed) {
      const auto skipped = output.discard(missed);
      missed -= skipped;
      if (skipped) lateFrames.fetch_add(skipped, std::memory_order_relaxed);
    }
    StemFrame f;
    const bool valid = started && !missed && output.pop(f);
    if (started && !valid && !starving) {
      ++underruns;
      starvationFrames = 0;
      tail = previous;
      envelope = 1;
    } else if (valid && starving) {
      // A short gap can end before the tail reaches zero. Crossfade from
      // its last value even when the resumed waveform has opposite polarity.
      tail = previous;
      envelope = 0;
    }
    starving = started && !valid;
    // A short interruption can catch up by dropping its expired prefix.
    // After 10 ms re-anchor to the next available result, even if inference
    // is slower than playback. Count the gap independently of partial drops.
    if (starving) missed = ++starvationFrames < rate / 100 ? missed + 1 : 0;
    envelope += std::clamp((valid ? 1.f : 0.f) - envelope, -1.f / 128, 1.f / 128);
    if (valid) {
      mixer.mix(f.stems.data(), envelope, previous.left, previous.right);
      mixer.monitor(f.original, previous.left, previous.right);
      if (envelope < 1) {
        previous.left = std::lerp(tail.left, previous.left, envelope);
        previous.right = std::lerp(tail.right, previous.right, envelope);
      }
      ++rendered;
      if (timestampValid) {
        const double ms = (time - f.time) * 1000;
        if (ms >= 0 && ms < 10000) { latency.store(ms); if (ms > maxLatency.load()) maxLatency.store(ms); }
        else ++clockErrors;
      }
    } else {
      previous.left = tail.left * envelope;
      previous.right = tail.right * envelope;
    }
    Frame out{previous.left, previous.right, time};
    mixer.finish(out.left, out.right);
    return out;
  }
};
// Repeatable, low-level broadband probe. The same function is used in Python
// to verify that audio actually arrived through the selected capture device.
inline float probe(uint64_t frame, unsigned rate) {
  const auto n = static_cast<uint32_t>((frame % rate) * 44100 / rate);
  uint32_t x = n * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  x = (x >> 22u) ^ x;
  return static_cast<float>((double(x) / 4294967295.0 - .5) * .035);
}
Json devices();
void run(Engine& engine, const Json& config);
}
