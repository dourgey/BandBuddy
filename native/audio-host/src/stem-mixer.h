#pragma once
#include "realtime-safety.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <numbers>

namespace bb::realtime {
struct StemMixer {
  static constexpr unsigned tracks = 4;
  static constexpr unsigned channels = 2;
  static constexpr unsigned controls = 5;
  static constexpr unsigned samplesPerFrame = tracks * channels;
  static constexpr unsigned levelCount = tracks + channels + 1;

  struct Peak {
    float block = 0;
    std::atomic<float> value{0};
    void include(float sample) { block = std::max(block, std::abs(sample)); }
    void publish() {
      auto peak = value.load(std::memory_order_relaxed);
      while (block > peak && !value.compare_exchange_weak(peak, block, std::memory_order_relaxed)) {}
      block = 0;
    }
    float drain() { return value.exchange(0, std::memory_order_relaxed); }
  };

  struct Ramp {
    float current, target, step = 0;
    unsigned remaining = 0;
    void set(float next, unsigned frames) {
      if (!frames) { current = target = next; remaining = 0; }
      else if (next != target) {
        target = next;
        remaining = frames;
        step = (target - current) / frames;
      }
    }
    float advance() {
      if (remaining) current = --remaining ? current + step : target;
      return current;
    }
  };

  struct Strip {
    // Only the render thread owns the snapshot, filter state and ramps.
    std::array<float, controls> desired{1.f, 1.f, 1.f, 1.f, 1.f};
    std::array<float, controls> current{1.f, 1.f, 1.f, 1.f, 1.f};
    bool ramping = false, flat = true;
    float low[channels]{}, belowHigh[channels]{};
    Peak peak;
  };

  // Single producer and single renderer each own one slot. Only the middle
  // slot changes hands, so one callback always sees a whole solo/mute edit.
  struct Targets {
    std::array<float, tracks * controls> strips;
    float gain, original;
  };
  static constexpr unsigned pending = 4;
  std::array<Targets, 3> snapshots{};
  unsigned reader = 0, writer = 2;
  std::atomic<unsigned> middle{1};
  std::array<Strip, tracks> strips;
  Ramp master{1, 1}, original{0, 0};
  unsigned fadeFrames = 0;
  float release = 0, limiter = 1;
  Peak leftPeak, rightPeak, reduction;
  float lowPole = 0, highPole = 0, slew = 0;
  bool hasMixed = false;

  void prepare(unsigned rate) {
    constexpr float tau = 2.f * std::numbers::pi_v<float>;
    lowPole = 1.f - std::exp(-tau * 250.f / rate);
    highPole = 1.f - std::exp(-tau * 4000.f / rate);
    slew = 1.f - std::exp(-1.f / (.003f * rate));
    fadeFrames = static_cast<unsigned>(std::lround(.004 * rate));
    release = releaseCoefficient(rate);
  }

  void setTargets(const float* targets, float gain = 1, bool compare = false) {
    auto& next = snapshots[writer];
    if (!std::isfinite(gain) || !std::all_of(targets, targets + next.strips.size(),
        [](float x) { return std::isfinite(x); })) return;
    std::copy_n(targets, next.strips.size(), next.strips.begin());
    next.gain = gain;
    next.original = compare ? 1.f : 0.f;
    writer = middle.exchange(writer | pending, std::memory_order_acq_rel) & ~pending;
  }

  void beginBlock() {
    if (middle.load(std::memory_order_acquire) & pending) {
      reader = middle.exchange(reader, std::memory_order_acq_rel) & ~pending;
      const auto& next = snapshots[reader];
      for (unsigned i = 0; i < tracks; ++i)
        std::copy_n(next.strips.data() + i * controls, controls, strips[i].desired.begin());
      master.set(next.gain, hasMixed ? fadeFrames : 0);
      original.set(next.original, hasMixed ? fadeFrames : 0);
    }
    for (auto& strip : strips) {
      if (!hasMixed) strip.current = strip.desired;
      strip.ramping = strip.current != strip.desired;
      strip.flat = strip.current[2] == 1 && strip.current[3] == 1 && strip.current[4] == 1
        && strip.desired[2] == 1 && strip.desired[3] == 1 && strip.desired[4] == 1;
    }
  }

  void mix(const float* stems, float envelope, float& left, float& right) {
    left = right = 0;
    hasMixed = true;
    for (unsigned track = 0; track < tracks; ++track) {
      auto& strip = strips[track];
      if (strip.ramping) {
        for (unsigned control = 0; control < controls; ++control) {
          auto& current = strip.current[control];
          const float delta = strip.desired[control] - current;
          const float next = current + slew * delta;
          // Rounding can stall the ramp just short of its target, especially above unity.
          current = std::abs(delta) < 1e-6f || next == current ? strip.desired[control] : next;
        }
      }
      for (unsigned channel = 0; channel < channels; ++channel) {
        const float input = stems[track * channels + channel];
        auto& low = strip.low[channel];
        auto& belowHigh = strip.belowHigh[channel];
        // Keep both filter histories warm even while the EQ is bypassed.
        low = filter(low, lowPole, input);
        belowHigh = filter(belowHigh, highPole, input);
        // Apply the difference from unity to complementary bands so neutral
        // controls reconstruct the input without filter rounding or delay.
        const float shaped = strip.flat ? input : input + (strip.current[2] - 1) * low
          + (strip.current[3] - 1) * (belowHigh - low)
          + (strip.current[4] - 1) * (input - belowHigh);
        const float output = strip.current[channel] * shaped;
        (channel == 0 ? left : right) += output;
        strip.peak.include(output * envelope);
      }
    }
  }

  void monitor(const std::array<float, channels>& source, float& left, float& right) {
    const float dry = original.advance();
    if (dry > 0) {
      left = std::lerp(left, source[0], dry);
      right = std::lerp(right, source[1], dry);
    }
  }

  void finish(float& left, float& right) {
    const float gain = master.advance();
    left *= gain;
    right *= gain;
    if (!std::isfinite(left)) left = 0.f;
    if (!std::isfinite(right)) right = 0.f;
    limiter = linkedPeakGain(std::max(std::abs(left), std::abs(right)), limiter, release);
    left = std::clamp(left * limiter, -outputCeiling, outputCeiling);
    right = std::clamp(right * limiter, -outputCeiling, outputCeiling);
    leftPeak.include(left);
    rightPeak.include(right);
    reduction.include(1 - limiter);
  }

  void endBlock() {
    for (auto& strip : strips) strip.peak.publish();
    leftPeak.publish();
    rightPeak.publish();
    reduction.publish();
  }

  void readLevels(float* levels) {
    for (unsigned track = 0; track < tracks; ++track)
      levels[track] = strips[track].peak.drain();
    levels[tracks] = leftPeak.drain();
    levels[tracks + 1] = rightPeak.drain();
    levels[tracks + 2] = reduction.drain();
  }

 private:
  static float filter(float state, float pole, float sample) {
    const float next = state + pole * (sample - state);
    // Flush inaudible tails before they reach subnormal values.
    return std::abs(next) < 1e-20f ? 0.f : next;
  }
};
}
