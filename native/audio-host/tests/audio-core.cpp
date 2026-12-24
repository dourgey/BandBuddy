#include "../src/realtime-safety.h"
#include "../src/realtime-audio.h"
#include "../src/input-clock.h"
#include "../src/timeline.h"
#include "../../audio-ipc/shared-audio.h"
#include "../../audio-ipc/worker-wait.h"
#include "../../audio-ipc/denormal-scope.h"
#include <complex>
#include <fstream>
#include <iostream>
#include <limits>

void require(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
void testRealtimeEndpointTiming() {
  bb::realtime::OutputClock clock;
  require(!clock.observe(20, 0, false), "device cursor can advance during startup silence");
  clock.submittedFrames += 480;
  require(!clock.observe(499, 1, true), "queued endpoint audio prevents a gap");
  require(!clock.observe(501, 0, true), "zero padding on a normal boundary is not a gap");
  require(clock.observe(510, 0, true), "cursor passing submitted audio reports a device underrun");
  require(!clock.observe(525, 0, true), "continuing device underrun counts once");
  clock.submittedFrames += 480;
  require(!clock.observe(800, 205, true), "queued output recovers from device underrun");
  require(clock.observe(1010, 0, true), "a later device underrun counts separately");

  auto ring = std::make_unique<bb::realtime::Ring<unsigned>>();
  ring->read.store(UINT32_MAX - 1);
  ring->write.store(UINT32_MAX - 1);
  const auto written = ring->pushBatch(4, [&](unsigned index, unsigned& frame) {
    require(ring->size() == 0, "render sees no partial hop before publication");
    frame = 42 + index;
    return true;
  });
  require(written == 4 && ring->size() == 4, "batch is published across the 32-bit ring rollover");
  for (unsigned i = 0; i < written; ++i) {
    unsigned frame;
    require(ring->pop(frame) && frame == 42 + i, "batch preserves frame order across rollover");
  }
}
void testRealtimeSeparationBuffer() {
  for (const double reserve : {.04, .24}) {
    auto engine = std::make_unique<bb::realtime::Engine>();
    engine->reserveSeconds = reserve;
    engine->mixer.prepare(engine->rate);
    const auto stemFrame = [](double time) {
      return bb::realtime::StemFrame{{.4f, -.5f, .4f, -.5f, .4f, -.5f, .4f, -.5f}, time};
    };
    for (unsigned i = 0; i < 5760; ++i)
      require(engine->output.push(stemFrame(9.8 + i / 48000.0)), "enqueue realtime hop");
    engine->mixer.beginBlock();
    engine->render(10.0);
    engine->render(10.0 + reserve - 1.0 / 48000);
    require(engine->rendered == 0 && engine->output.size() == 5760, "reserve before first playback");
    const double firstOutput = 10.0 + reserve;
    const auto first = engine->render(firstOutput);
    engine->mixer.endBlock();
    require(engine->rendered == 1 && engine->underruns == 0, "start at configured reserve");
    require(std::abs(first.left - 1.6f / 128) < 1e-7 && first.right == -2.f / 128, "startup fade applies to the summed output");
    std::array<float, bb::realtime::StemMixer::levelCount> peaks{};
    engine->mixer.readLevels(peaks.data());
    for (unsigned i = 0; i < 4; ++i) require(peaks[i] == .5f / 128, "meter includes the render fade");
    require(peaks[4] == 0 && peaks[5] == 0, "four-stem models leave the remaining meters silent");
    require(peaks[6] == first.left && peaks[7] == -first.right && peaks[8] == 0, "master meters include the same fade");
    require(std::abs(engine->latency.load() - (firstOutput - 9.8) * 1000) < 1e-8, "measured latency includes configured reserve");
    engine->mixer.beginBlock();
    for (unsigned i = 1; i < 5760; ++i) {
      const auto sample = engine->render(firstOutput + i / 48000.0);
      if (i >= 127) require(std::abs(sample.left - .784f) < 1e-6 && sample.right == -.98f,
        "linked protection preserves the stereo image of a hot sum");
    }
    const auto firstMissing = engine->render(firstOutput + 5760 / 48000.0);
    require(firstMissing.left > 0 && firstMissing.left < .784f && firstMissing.right > -.98f, "missing samples fade from the previous output");
    for (unsigned i = 5761; i < 5900; ++i) engine->render(firstOutput + i / 48000.0);
    const auto silent = engine->render(firstOutput + 5900 / 48000.0);
    engine->mixer.endBlock();
    engine->mixer.readLevels(peaks.data());
    require(std::abs(peaks[6] - .784f) < 1e-6 && peaks[7] == .98f && std::abs(peaks[8] - .51f) < 1e-6,
      "master reports the post-limiter output and maximum attenuation");
    require(silent.left == 0 && silent.right == 0 && engine->underruns == 1, "one starvation episode fades to silence");
    require(std::abs(engine->maxLatency.load() - (firstOutput - 9.8) * 1000) < 1e-8, "capture timestamps advance at render rate");
    const auto previousLatency = engine->maxLatency.load();
    for (unsigned i = 0; i < 141; ++i) require(engine->output.push(stemFrame(9.92 + i / 48000.0)), "queue late frames");
    require(engine->output.push(stemFrame(9.0)), "enqueue source frame after unreliable DAC sample");
    engine->render(15.0, false);
    require(engine->lateFrames == 141 && engine->output.size() == 0 && !engine->starving, "drop exactly the frames missed during starvation");
    require(engine->maxLatency.load() == previousLatency && engine->clockErrors == 0, "unreliable DAC estimate does not pollute latency");
    require(engine->output.push(stemFrame(12.0)), "enqueue future source timestamp");
    engine->render(11.0);
    require(engine->clockErrors == 1, "future capture timestamp counts as a clock error");
  }
  auto engine = std::make_unique<bb::realtime::Engine>();
  engine->reserveSeconds = 0;
  engine->mixer.prepare(engine->rate);
  engine->mixer.beginBlock();
  for (unsigned i = 0; i < 128; ++i) {
    engine->output.push({{.5f, .25f}, 1});
    engine->render(1.5);
  }
  for (unsigned i = 0; i < 8; ++i) engine->render(1.5);
  // The late portion arrives in two separate publications.
  for (unsigned i = 0; i < 4; ++i) engine->output.push({{.75f}, 1});
  auto last = engine->render(1.5);
  for (unsigned i = 0; i < 5; ++i) engine->output.push({{.75f}, 1});
  for (unsigned i = 0; i < 128; ++i) {
    engine->output.push({{-.5f, -.25f}, 1});
    const auto frame = engine->render(1.5);
    require(std::abs(frame.left - last.left) <= 1.f/128, "short gap rejoins the live waveform smoothly");
    last = frame;
  }
  engine->mixer.endBlock();
  require(engine->lateFrames == 9 && engine->underruns == 1 && last.left == -.5f && last.right == -.25f,
    "one gap drops only expired audio, even when the next block is also late");

  // A stalled producer may resume at exactly realtime speed or below it.
  // It cannot pay back an unbounded deficit by producing extra frames.
  for (unsigned gap : {engine->rate, engine->rate / 20, engine->rate / 20}) {
    for (unsigned i = 0; i < gap; ++i) engine->render(2);
    const auto rendered = engine->rendered.load();
    engine->mixer.beginBlock();
    for (unsigned i = 0; i < 256; ++i) {
      engine->output.push({{.25f, -.25f}, 1});
      last = engine->render(2);
    }
    engine->mixer.endBlock();
    require(engine->rendered == rendered + 256 && last.left == .25f && last.right == -.25f,
      "long underrun fades back in without waiting for faster-than-realtime inference");
  }
  require(engine->underruns == 4 && engine->lateFrames == 9, "recovery counts each episode and only discarded frames");
}
void testRealtimeMaster() {
  using namespace bb::realtime;
  for (const unsigned rate : {44100u, 48000u}) {
    auto engine = std::make_unique<Engine>();
    engine->rate = rate;
    engine->mixer.prepare(rate);
    engine->reserveSeconds = 0;
    constexpr unsigned count = 1024;
    std::array<float, count * StemMixer::samplesPerFrame> stems{};
    std::array<float, count * 2> original{};
    std::array<double, count> stamps{};
    for (unsigned i = 0; i < count; ++i) {
      stems[StemMixer::samplesPerFrame*i + 10] = .25f;
      original[2*i] = -.25f;
      original[2*i + 1] = i / 2048.f;
      stamps[i] = 1 + i / double(rate);
    }
    for (unsigned adjusted : {count - 2, count, count + 2}) {
      require(engine->writeMix(stems.data(), original.data(), stamps.data(), count, adjusted) == adjusted,
        "publish aligned monitor data");
      for (unsigned n = 0; n < adjusted; ++n) {
        StemFrame sample;
        const auto position = n * double(count - 1) / (adjusted - 1);
        require(engine->output.pop(sample) && sample.stems[10] == .25f && std::abs(sample.original[1] - position / 2048.) < 1e-6 &&
          std::abs(sample.time - (1 + position / rate)) < 1e-10, "original and timestamps share drift correction");
      }
    }

    engine->writeMix(stems.data(), original.data(), stamps.data(), count, count);
    std::array<float, StemMixer::tracks * StemMixer::controls> targets;
    targets.fill(1);
    unsigned cursor = 0;
    const auto render = [&] { return engine->render(1.5 + cursor++ / double(rate)); };
    const auto ramp = engine->mixer.fadeFrames;
    engine->mixer.beginBlock();
    for (unsigned i = 0; i < 128; ++i) render();
    engine->mixer.endBlock();
    engine->mixer.setTargets(targets.data(), 0, false);
    engine->mixer.setTargets(targets.data(), 1, true);
    engine->mixer.beginBlock();
    for (unsigned i = 0; i < ramp; ++i) {
      const auto f = render();
      const auto dry = float(i + 1) / ramp;
      require(std::abs(f.left - (.25f - dry * .5f)) < 2e-6 && std::abs(f.right - (cursor-1) / 2048.f * dry) < 2e-6,
        "latest snapshot switches to the original at the playing frame with a continuous fade");
    }
    engine->mixer.endBlock();
    for (auto [gain, compare] : {std::pair{0.f, true}, std::pair{.5f, false}}) {
      engine->mixer.setTargets(targets.data(), gain, compare);
      engine->mixer.beginBlock();
      for (unsigned i = 0; i < ramp; ++i) render();
      const auto out = render();
      require(out.left == gain * .25f && out.right == 0, "master mute covers both paths and does not clear the mix");
      engine->mixer.endBlock();
    }
    float l = std::numeric_limits<float>::quiet_NaN(), r = std::numeric_limits<float>::infinity();
    engine->mixer.finish(l, r);
    require(l == 0 && r == 0, "non-finite samples cannot reach master output");
    require(engine->underruns == 0 && engine->lateFrames == 0 && engine->rendered == cursor, "comparison never restarts the queue");
  }
}
void testRealtimeSteadyClock() {
  constexpr unsigned rate = 48000, steadyFrames = 60 * rate;
  constexpr double start = 100, initialAge = .15;
  for (const auto [hop, reserve] : {std::pair{2880u, .04}, std::pair{24000u, .24}}) {
    auto engine = std::make_unique<bb::realtime::Engine>();
    engine->mixer.prepare(rate);
    engine->reserveSeconds = reserve;
    unsigned published = 0;
    for (unsigned frame = 0; engine->rendered < steadyFrames; ++frame) {
      require(frame < steadyFrames + rate, "simulated output reaches sixty seconds");
      if (frame == published)
        published += engine->output.pushBatch(hop, [&](unsigned index, bb::realtime::StemFrame& sample) {
          const auto sourceFrame = published + index;
          sample = {{bb::realtime::probe(sourceFrame, rate), 0}, start - initialAge + sourceFrame / double(rate)};
          return true;
        });
      if (frame % 128 == 0) engine->mixer.beginBlock();
      const auto rendered = static_cast<unsigned>(engine->rendered.load());
      const auto output = engine->render(start + frame / double(rate));
      if (rendered >= 128)
        require(output.left == bb::realtime::probe(rendered, rate), "steady clock preserves the captured frame sequence");
      if (frame % 128 == 127) engine->mixer.endBlock();
    }
    const double expected = (initialAge + reserve) * 1000, measured = engine->maxLatency.load();
    require(engine->clockErrors == 0 && engine->underruns == 0, "sixty-second simulated render stays continuous");
    require(std::abs(measured - expected) <= 1000.001 / rate, "capture-to-render latency agrees with the simulated clock");
    std::cout << nlohmann::json{{"simulatedSteadySeconds", 60}, {"reserveMs", reserve * 1000},
      {"renderedFrames", steadyFrames}, {"maxLatencyMs", measured}, {"underruns", engine->underruns.load()}}.dump() << '\n';
  }
  for (unsigned sampleRate : {44100u, 48000u}) {
    float peak = 0;
    double power = 0;
    for (unsigned frame = 0; frame < sampleRate; ++frame) {
      const float value = bb::realtime::probe(frame, sampleRate);
      peak = std::max(peak, std::abs(value));
      power += value * value;
      require(value == bb::realtime::probe(frame + sampleRate, sampleRate), "probe repeats every second");
    }
    require(peak <= .0175f && std::sqrt(power / sampleRate) < .0102, "probe stays at low amplitude");
  }
}
void testRealtimeStemMixer() {
  using Mixer = bb::realtime::StemMixer;
  using Targets = std::array<float, Mixer::tracks * Mixer::controls>;
  static_assert(Mixer::samplesPerFrame == 12 && Mixer::tracks * Mixer::controls == 30 && Mixer::levelCount == 9);
  std::array<float, Mixer::samplesPerFrame> stems{.07f, -.02f, .11f, .03f, -.04f, .05f, .13f, -.09f, .08f, .05f, .02f, -.06f};
  for (const unsigned rate : {44100u, 48000u}) {
    Mixer mixer;
    mixer.prepare(rate);
    Targets targets;
    targets.fill(1.f);
    float left = 0, right = 0;
    mixer.beginBlock();
    for (unsigned n = 0; n < 2048; ++n) {
      auto frame = stems;
      const auto modulation = float(std::sin(n * .42));
      for (auto& sample : frame) sample *= modulation;
      mixer.mix(frame.data(), 1, left, right);
      require(left == frame[0] + frame[2] + frame[4] + frame[6] + frame[8] + frame[10] &&
              right == frame[1] + frame[3] + frame[5] + frame[7] + frame[9] + frame[11], "neutral mixer reconstructs stereo sample-for-sample");
    }
    mixer.endBlock();
    const auto apply = [&](unsigned frames) {
      mixer.setTargets(targets.data());
      mixer.beginBlock();
      for (unsigned n = 0; n < frames; ++n) mixer.mix(stems.data(), 1, left, right);
      mixer.endBlock();
    };
    std::array<float, Mixer::levelCount> peaks{};
    mixer.readLevels(peaks.data());
    apply(1);
    const auto originalLeft = left, originalRight = right;
    targets[0] = targets[1] = 0.f;
    apply(1);
    require(left < originalLeft && std::abs(left - originalLeft) < .001f &&
            right > originalRight && std::abs(right - originalRight) < .001f, "mute begins with a smooth stereo ramp");
    apply(rate / 20);
    require(std::abs(left - (stems[2] + stems[4] + stems[6] + stems[8] + stems[10])) < 1e-6f &&
            std::abs(right - (stems[3] + stems[5] + stems[7] + stems[9] + stems[11])) < 1e-6f, "mute leaves every other stem intact");
    for (unsigned i = 1; i < Mixer::tracks - 1; ++i) targets[i * Mixer::controls] = targets[i * Mixer::controls + 1] = 0.f;
    targets[25] = 1.f;
    targets[26] = 2.f;
    apply(rate / 20);
    mixer.readLevels(peaks.data());
    apply(128);
    mixer.readLevels(peaks.data());
    require(std::abs(left - stems[10]) < 1e-6f && std::abs(right - 2 * stems[11]) < 1e-6f, "solo gain and balance independently affect the stereo channels");
    for (unsigned i = 0; i < Mixer::tracks - 1; ++i) require(peaks[i] == 0, "muted stems have no output peak");
    require(std::abs(peaks[5] - .12f) < 1e-6f, "post-fader meters display only the solo stem");
    mixer.readLevels(peaks.data());
    for (const float peak : peaks) require(peak == 0, "meter reads drain accumulated peaks");

    targets.fill(1.f);
    apply(rate / 16);
    apply(128);
    require(left == originalLeft && right == originalRight, "reset reaches exact unity after a ramp");
    const auto flatLeft = left;
    targets[2] = 3.98f;
    apply(1);
    require(left > flatLeft && left - flatLeft < .003f, "EQ resumes with warm filter history and a smooth ramp");
    apply(rate / 16);
    require(mixer.strips[0].current[2] == targets[2], "boosted EQ reaches its target");
    targets.fill(1.f);
    apply(rate / 16);
    apply(128);
    require(left == flatLeft, "flat EQ restores exact reconstruction");

    constexpr double tau = 2 * std::numbers::pi;
    const std::array<unsigned, 3> frequencies{50, 1000, 16000};
    for (unsigned band = 0; band < frequencies.size(); ++band) {
      Mixer eq;
      eq.prepare(rate);
      targets.fill(1.f);
      targets[2 + band] = 2.f;
      eq.setTargets(targets.data());
      eq.beginBlock();
      for (unsigned tone = 0; tone < frequencies.size(); ++tone) {
        const double angle = tau * frequencies[tone] / rate;
        const auto z = std::polar(1.0, -angle);
        const auto response = [&](double cutoff) {
          const double decay = std::exp(-tau * cutoff / rate);
          return (1 - decay) / (1.0 - decay * z);
        };
        const auto low = response(250), belowHigh = response(4000);
        const std::array bandResponse{low, belowHigh - low, 1.0 - belowHigh};
        const double expected = std::abs(1.0 + bandResponse[band]);
        std::array<float, Mixer::samplesPerFrame> frame{};
        double outputPower = 0, inputPower = 0;
        for (unsigned n = 0; n < rate / 5; ++n) {
          frame[0] = float(.1 * std::sin(n * angle));
          eq.mix(frame.data(), 1, left, right);
          if (n >= rate / 10) {
            outputPower += left * left;
            inputPower += frame[0] * frame[0];
          }
          require(right == 0, "tone EQ has no channel crosstalk");
        }
        const double measured = std::sqrt(outputPower / inputPower);
        require(std::abs(measured - expected) < .001, "tone EQ measured response matches the band response");
        if (tone == band) require(measured > 1.6, "each tone control boosts its corresponding band");
      }
      eq.endBlock();
    }
  }
}
void testDenormals() {
#ifdef BB_AUDIO_SSE2
  const auto original = _mm_getcsr();
  _mm_setcsr(original & ~0x8040u);
  const auto callerMode = _mm_getcsr();
  bool flushedFloat = false, flushedDouble = false, normalUnchanged = false;
  {
    bb::DenormalScope scope;
    volatile float tiny = std::numeric_limits<float>::min(), half = .5f;
    volatile double tail = std::numeric_limits<double>::min(), decay = .5;
    volatile float normal = .25f;
    flushedFloat = tiny * half == 0.f;
    flushedDouble = tail * decay == 0.;
    normalUnchanged = normal * half == .125f;
    { bb::DenormalScope nested; }
    require((_mm_getcsr() & 0x8040u) == 0x8040u, "nested DSP scope retains denormal protection");
  }
  const bool restored = _mm_getcsr() == callerMode;
  _mm_setcsr(original);
  require(flushedFloat && flushedDouble, "float and double filter tails flush to silence");
  require(normalUnchanged && restored, "DSP scope preserves audible samples and driver's floating-point state");
#endif
}
void testPlaybackEq() {
  const auto config = [](double hz, double gain) { return nlohmann::json{{"enabled", true}, {"mode", "parametric"}, {"nodes", {{{"frequency", hz}, {"gainDb", gain}, {"q", 12}}}}}; };
  // A control update must not replace the audible blend mid-transition.
  bb::PlaybackEq changing, reference;
  changing.configure(config(1000, -12), 48000); reference.configure(config(1000, -12), 48000);
  changing.beginBlock(); reference.beginBlock();
  for (unsigned i = 0; i < 768; ++i) {
    float a = float(.25 * std::sin(i * 2 * 3.141592653589793 * 1000 / 48000)), b = a, c = a, d = a;
    changing.sample(a, b); reference.sample(c, d);
  }
  changing.configure(config(20, 12), 48000); changing.beginBlock(); reference.beginBlock();
  float a = .1f, b = a, c = a, d = a;
  changing.sample(a, b); reference.sample(c, d);
  require(std::abs(a - c) < 1e-6, "EQ update preserves in-flight crossfade");
  // Paused audio consumes no blocks: arbitrary pointer bursts must stay bounded
  // and the first resumed block must eventually converge to the newest target.
  bb::PlaybackEq burst;
  for (unsigned i = 0; i < 2000; ++i) burst.configure(config(1000, i % 2 ? -9 : 12), 48000);
  double power = 0;
  for (unsigned i = 0; i < 24000; ++i) {
    if (i % 128 == 0) burst.beginBlock();
    float left = float(.25 * std::sin(i * 2 * 3.141592653589793 * 1000 / 48000)), right = -left;
    burst.sample(left, right);
    require(std::isfinite(left) && std::abs(left) < .3f && left == -right, "EQ finite stereo output without clipping");
    if (i >= 12000) power += left * left;
  }
  require(std::abs(std::sqrt(power / 12000) - .25 / std::sqrt(2.) * std::pow(10., -9. / 20)) < .001, "EQ burst reaches latest target");
  for (unsigned rate : {44100u, 48000u, 96000u}) {
    bb::PlaybackEq sweep; double peak = 0, step = 0; float last = 0;
    for (unsigned i = 0; i < rate * 3; ++i) {
      if (i % 128 == 0) {
        const unsigned block = i / 128;
        auto target = config(20 * std::pow(1000., (block % 100) / 99.), block % 2 ? 12 : -12);
        if (block % 17 == 0) target = {{"enabled", false}};
        else if (block % 13 == 0) target = {{"enabled", true}, {"mode", "graphic"}, {"graphicGains", std::vector<double>(10, 12)}};
        else if (block % 11 == 0) target["nodes"] = nlohmann::json::array();
        sweep.configure(target, rate); sweep.beginBlock();
      }
      float left = float(.25 * std::sin(i * 2 * 3.141592653589793 * 1000 / rate)), right = -left;
      sweep.sample(left, right);
      require(std::isfinite(left) && left == -right, "EQ sweep preserves finite independent channels");
      peak = std::max(peak, std::abs(double(left))); step = std::max(step, std::abs(double(left - last))); last = left;
    }
    require(peak < .35 && step < .06, "EQ rapid sweep has no clipping or abrupt sample jumps");
    std::cout << nlohmann::json{{"eqSweepRate", rate}, {"seconds", 3}, {"peak", peak}, {"maximumSampleStep", step}}.dump() << '\n';
  }
}
void wave(const std::filesystem::path& path, float value, unsigned frames = 48000) {
  std::ofstream out(path, std::ios::binary); bb::writeWaveHeader(out, 48000, 2, frames * 8);
  for (unsigned i = 0; i < frames * 2; ++i) out.write(reinterpret_cast<const char*>(&value), 4);
}
int bridge(const std::filesystem::path& mapping, const std::filesystem::path& inputPath, const std::filesystem::path& outputPath, unsigned maximum = 128) {
  bb::AudioThreadPriority scheduling;
  bb::WaveReader input(inputPath); bb::ipc::Client client(mapping, maximum);
  std::ofstream out(outputPath, std::ios::binary); bb::writeWaveHeader(out, input.rate(), 2, input.frames() * 8);
  auto deadline = std::chrono::steady_clock::now();
  bb::WorkerWait idle;
  unsigned iteration = 0;
  unsigned lateCallbacks = 0; double maximumLateUs = 0;
  for (std::uint64_t position = 0; position < input.frames();) {
    const unsigned requested = (++iteration % 3 == 0) ? std::max(1u, maximum / 3) : maximum;
    std::array<float, 8192 * 2> dry{}, wet{}; const auto frames = unsigned(std::min<std::uint64_t>(requested, input.frames() - position));
    input.read(position, dry.data(), frames);
    const double lateUs = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - deadline).count();
    if (lateUs > frames * 1e6 / input.rate()) ++lateCallbacks;
    maximumLateUs = std::max(maximumLateUs, lateUs);
    client.process(dry.data(), wet.data(), frames, input.channels(), position, input.rate(), 120, true);
    out.write(reinterpret_cast<const char*>(wet.data()), frames * 8);
    position += frames;
    deadline += std::chrono::nanoseconds(std::uint64_t(frames * 1e9 / input.rate())); idle.wait(deadline - std::chrono::steady_clock::now());
  }
  std::cout << nlohmann::json{{"misses", client.misses.load()}, {"invalid", client.invalid.load()}, {"latencyFrames", client.latency()},
    {"probeLateCallbacks", lateCallbacks}, {"probeMaxLateUs", maximumLateUs}, {"realtimePriority", scheduling.active()}}.dump() << '\n';
  return 0;
}
int run(int argc, char** argv) {
  if ((argc == 5 || argc == 6) && std::string(argv[1]) == "--bridge") return bridge(std::filesystem::u8path(argv[2]), std::filesystem::u8path(argv[3]), std::filesystem::u8path(argv[4]), argc == 6 ? unsigned(std::stoul(argv[5])) : 128);
  const auto root = std::filesystem::temp_directory_path() / ("bb-core-test-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
  std::filesystem::create_directories(root);
  try {
    testDenormals();
    testRealtimeEndpointTiming();
    testRealtimeSeparationBuffer();
    testRealtimeMaster();
    testRealtimeSteadyClock();
    testRealtimeStemMixer();
    testPlaybackEq();
    bb::OutputSafety safety;
    float samples[] = {std::numeric_limits<float>::infinity(), std::numeric_limits<float>::quiet_NaN(), 2, -4, .4f, -.4f};
    safety.finish(samples, 3, 2, 48000, std::chrono::steady_clock::now());
    for (float v : samples) require(std::isfinite(v) && std::abs(v) <= .98001f, "finite output ceiling");
    require(safety.invalidSamples == 2 && safety.limitedFrames == 1, "output diagnostics");
    require(std::abs(samples[2] * 2 + samples[3]) < 1e-6, "stereo linked protection");
    nlohmann::json clocks = nlohmann::json::array();
    for (double ppm : {-800., 0., 800.}) {
      bb::InputClockBridge clock(44100, 48000, 1, 128); std::array<float, 256> in{}, out{}; in.fill(.25f);
      double inputFrames = 0; unsigned minLevel = 65536, maxLevel = 0; double maxError = 0;
      // Two minutes, distinct nominal rates plus independent +/-800 ppm drift.
      for (unsigned block = 0; block < 45000; ++block) {
        inputFrames += 128. * 44100 / 48000 * (1 + ppm / 1e6);
        const auto frames = unsigned(inputFrames); inputFrames -= frames; clock.push(in.data(), frames);
        if (clock.pull(out.data(), 128) && block > 1000) for (unsigned f = 0; f < 128; ++f) maxError = std::max(maxError, std::abs(double(out[f]) - .25));
        if (block > 1000) { minLevel = std::min(minLevel, clock.levelFrames.load()); maxLevel = std::max(maxLevel, clock.levelFrames.load()); }
      }
      require(!clock.overflows && !clock.underruns, "ASRC continuous clock drift");
      require(maxError < 1e-5 && minLevel > 128 && maxLevel < 2000, "ASRC gain and FIFO bound");
      clocks.push_back({{"ppm", ppm}, {"minimumFrames", minLevel}, {"maximumFrames", maxLevel}, {"ratio", clock.ratio.load()}});
    }
    auto a = root / "a.wav", b = root / "b.wav"; wave(a, .1f); wave(b, .2f);
    {
      auto shortTrack = root / "short.wav"; wave(shortTrack, -.125f, 256);
      bb::Timeline timeline({{"tracks", {{{"id", "a"}, {"path", shortTrack.string()}, {"gain", 2}},
        {{"id", "muted"}, {"path", shortTrack.string()}, {"gain", 0}}}}, {"playbackRate", .2}}, 48000);
      std::array<float, 256> out{};
      timeline.play();
      for (unsigned i = 0; i < 50 && timeline.playing(); ++i) {
        out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(1));
      }
      const auto state = timeline.state(true);
      require(state.at("ended") && state.at("positionMs") > 1, "natural end at minimum practice speed");
      require(state.at("trackPeaks").at("a") == .25 && state.at("trackPeaks").at("muted") == 0, "measured post-fader track peaks");
      require(timeline.state().at("trackPeaks").at("a") == 0, "meter read drains peaks");
      timeline.play();
      require(timeline.positionMs() == 0, "natural end rewinds on next play");
      for (unsigned i = 0; i < 50 && timeline.positionFrames() == 0; ++i) {
        out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(1));
      }
      require(timeline.positionFrames() == 128 && out.back() < -.24f, "replay consumes the new generation");
    }
    {
      // Time just the callback. Throttle outside it so disk prefetch can keep up.
      nlohmann::json tracks = nlohmann::json::array();
      for (int i = 0; i < 11; ++i) tracks.push_back({{"id", std::to_string(i)}, {"path", a.string()}, {"gain", .5}});
      bb::Timeline timeline({{"tracks", tracks}, {"loopEndMs", 500}}, 48000);
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
      timeline.play();
      std::array<float, 256> buffer{};
      std::vector<double> micros;
      for (unsigned i = 0; i < 3200; ++i) {
        if (i % 4 == 0) std::this_thread::sleep_for(std::chrono::milliseconds(1));
        buffer.fill(0);
        const auto start = std::chrono::steady_clock::now();
        timeline.mix(buffer.data(), 128);
        const auto elapsed = std::chrono::steady_clock::now() - start;
        if (i >= 128 && buffer.back() > 0) {
          require(std::abs(buffer.back() - .55f) < .00001f, "eleven-track amplitude");
          micros.push_back(std::chrono::duration<double, std::micro>(elapsed).count());
        }
      }
      require(micros.size() > 2800, "eleven-track callback throughput");
      std::sort(micros.begin(), micros.end());
      std::cout << nlohmann::json{{"callbackFrames", 128}, {"tracks", 11}, {"medianUs", micros[micros.size()/2]}, {"p95Us", micros[micros.size()*95/100]}, {"measured", micros.size()}}.dump() << std::endl;
    }
    {
      // Placement is virtual: seeking to a short capture at minute 25 must
      // read only that block, with no leading-silence processing or file.
      nlohmann::json config = {{"path", a.string()}, {"durationMs", 1800000}, {"offsetMs", 1500000}, {"clockRatio", 1.001}};
      const auto started = std::chrono::steady_clock::now();
      bb::RecordingSource source(config, 48000); std::array<float, 1024> out{};
      source.read(72000000 + 12000, out.data(), 512);
      for (float sample : out) require(std::abs(sample - .1f) < 1e-6, "compact recording virtual offset and clock correction");
      require(std::chrono::steady_clock::now() - started < std::chrono::milliseconds(250), "long song cannot gate first recording block");
      source.read(0, out.data(), 512);
      for (float sample : out) require(sample == 0, "virtual silence before recording");
      source.read(72000000 + 96000, out.data(), 512);
      for (float sample : out) require(sample == 0, "virtual silence after recording");
      config["rate"] = .75; config["pitch"] = 3;
      bb::RecordingSource stretched(config, 48000);
      stretched.read(96000000 + 16000, out.data(), 512);
      for (float sample : out) require(std::isfinite(sample), "recording stretch remains finite at arbitrary seek");
      for (double rate : {.2 / 4, 4 / .2}) {
        config["rate"] = rate; config["offsetMs"] = 0;
        bb::RecordingSource extreme(config, 48000);
        extreme.read(0, out.data(), 512);
        for (float sample : out) require(std::isfinite(sample), "extreme relative recording speed");
        require(std::any_of(out.begin(), out.end(), [](float value) { return std::abs(value) > .01f; }), "relative speed retains audible samples");
      }
    }
    {
      const auto track = [&](const auto& file) { return nlohmann::json{{"id", "recording"}, {"gain", 1}, {"recording", {{"path", file.string()}, {"durationMs", 1000}}}}; };
      bb::Timeline timeline({{"tracks", nlohmann::json::array({track(a)})}}, 48000);
      timeline.play(); std::array<float, 256> out{};
      for (unsigned i = 0; i < 20; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2)); }
      const auto generation = timeline.state().at("generation");
      timeline.pause(); timeline.attach(nlohmann::json::array({track(b)})); timeline.update({{"tracks", {{{"id", "recording"}, {"gain", 1}}}}});
      // A paused full prefetch queue cannot retire a worker by a wall timer.
      require(timeline.state().at("sourceRevision") < timeline.state().at("requestedSourceRevision"), "paused source retains old worker until decoder transition");
      timeline.play(); float previous = .1f;
      for (unsigned i = 0; i < 110; ++i) {
        out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2));
        for (unsigned f = 0; f < 128; ++f) { require(std::abs(out[f * 2] - previous) < .002, "recording tone crossfade has no discontinuity"); previous = out[f * 2]; }
      }
      require(std::abs(previous - .2f) < 1e-6 && timeline.state().at("generation") == generation, "recording tone change preserves transport");
      require(timeline.state().at("sourceRevision") == timeline.state().at("requestedSourceRevision"), "decoder acknowledges completed recording crossfade");
      timeline.attach(nlohmann::json::array(), true); timeline.update({{"tracks", nlohmann::json::array()}});
      for (unsigned i = 0; i < 100; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2)); }
      require(std::all_of(out.begin(), out.end(), [](float value) { return value == 0; }), "deleted recording no longer reads or sounds");
    }
    {
      bb::Timeline timeline({{"tracks", {{{"id", "a"}, {"path", a.string()}, {"gain", 1}}, {{"id", "b"}, {"path", b.string()}, {"gain", 2}}}}, {"loopStartMs", 200}, {"loopEndMs", 400}}, 48000);
      timeline.play(); std::array<float, 256> out{};
      for (unsigned i = 0; i < 180; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(1)); if (i > 5) require(std::abs(out[0] - .5f) < 1e-5, "synchronous multi-track mix"); }
      const auto meters = timeline.state().at("levels");
      require(std::abs(meters.at("a").get<float>() - .1f) < 1e-5 && std::abs(meters.at("b").get<float>() - .4f) < 1e-5, "post-fader waveform levels");
      require(timeline.state().at("wraps") == 1, "count consumed loops, not prefetch");
      require(timeline.positionMs() >= 200 && timeline.positionMs() < 400, "sample loop boundary");
      timeline.update({{"loopStartMs", 210}});
      timeline.update({{"loopEndMs", 320}});
      for (unsigned i = 0; i < 130; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(1)); }
      require(timeline.positionMs() >= 210 && timeline.positionMs() < 320, "partial loop edits preserve both endpoints");
      const auto wraps = timeline.state().at("wraps");
      timeline.pause(); const auto before = timeline.positionMs(); timeline.mix(out.data(), 128); require(timeline.positionMs() == before, "pause freezes clock");
      for (unsigned i = 0; i < 40; ++i) {
        timeline.seek(201 + i);
        timeline.mix(out.data(), 128);
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
      }
      require(timeline.state().at("wraps") == wraps, "paused seeks are not loops");
      timeline.seek(250); require(std::abs(timeline.positionMs() - 250) < .001, "paused seek publishes position"); timeline.play();
      for (unsigned i = 0; i < 10; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2)); }
      require(timeline.positionMs() >= 250 && timeline.positionMs() < 280, "seek discards old generation");
      const auto eqGeneration = timeline.state().at("generation"), eqUnderruns = timeline.state().at("underruns");
      for (unsigned i = 0; i < 200; ++i) {
        const nlohmann::json node = {{"frequency", 100 + i * 70}, {"gainDb", i % 2 ? -12 : 12}, {"q", 12}};
        const nlohmann::json eq = {{"enabled", true}, {"mode", "parametric"}, {"nodes", nlohmann::json::array({node})}};
        timeline.update({{"eq", eq}});
        out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2));
        for (float sample : out) require(std::isfinite(sample) && sample > 0 && sample < .7, "EQ edits preserve continuous timeline audio");
      }
      require(timeline.state().at("generation") == eqGeneration && timeline.state().at("underruns") == eqUnderruns && timeline.playing(), "EQ edits never seek or starve timeline");
    }
    {
      auto lead = root / "lead.wav", harmony = root / "harmony.wav"; wave(lead, .025f); wave(harmony, .075f);
      bb::Timeline timeline({{"tracks", {{{"id", "vocals"}, {"path", a.string()}, {"gain", 1}}}}}, 48000);
      timeline.play(); std::array<float, 256> out{};
      for (unsigned i = 0; i < 20; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2)); }
      const auto generation = timeline.state().at("generation"); const auto before = timeline.positionMs();
      timeline.attach({{{"id", "lead_vocals"}, {"path", lead.string()}}, {{"id", "backing_vocals"}, {"path", harmony.string()}}});
      timeline.update({{"tracks", {{{"id", "vocals"}, {"gain", 0}}, {{"id", "lead_vocals"}, {"gain", 1}}, {{"id", "backing_vocals"}, {"gain", 1}}}}});
      for (unsigned i = 0; i < 110; ++i) {
        out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2));
        for (float sample : out) require(std::abs(sample - .1f) < 1e-6, "vocal group crossfade preserves sum across incremental attach");
      }
      require(timeline.positionMs() > before && timeline.state().at("generation") == generation, "attach preserves running transport generation");
      timeline.update({{"tracks", {{{"id", "vocals"}, {"gain", 1}}, {{"id", "lead_vocals"}, {"gain", 0}}, {{"id", "backing_vocals"}, {"gain", 0}}}}});
      for (unsigned i = 0; i < 25; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2)); for (float sample : out) require(std::abs(sample - .1f) < 1e-6, "reverse vocal crossfade preserves sum"); }
      timeline.update({{"tracks", {{{"id", "backing_vocals"}, {"gain", 1}}}}});
      for (unsigned i = 0; i < 25; ++i) { out.fill(0); timeline.mix(out.data(), 128); std::this_thread::sleep_for(std::chrono::milliseconds(2)); }
      for (float sample : out) require(std::abs(sample - .075f) < 1e-6, "removed tracks remain silent after source refresh");
    }
    std::ostringstream large; bb::writeWaveHeader(large, 48000, 2, 0x100000008ull);
    require(large.str().size() == 80 && large.str().substr(0, 4) == "RF64" && large.str().substr(12, 4) == "ds64", "RF64 reserved header");
    std::cout << nlohmann::json{{"passed", true}, {"asrc", clocks}, {"checks", {"realtime-stem-mixer", "realtime-reserve", "eq-uninterrupted-crossfade", "eq-2000-paused-edits", "eq-three-rate-sweep", "finite-stereo-protection", "asrc-120s-three-drifts", "native-multitrack", "sample-loop", "seek-generation", "vocal-attach-crossfade", "removed-track-silence", "rf64"}}}.dump() << '\n';
    std::filesystem::remove_all(root); return 0;
  } catch (...) { std::filesystem::remove_all(root); throw; }
}
#ifdef _WIN32
int wmain(int argc, wchar_t** argv) {
  std::vector<std::string> args; for (int i = 0; i < argc; ++i) { auto s = std::filesystem::path(argv[i]).u8string(); args.emplace_back(s.begin(), s.end()); }
  std::vector<char*> pointers; for (auto& s : args) pointers.push_back(s.data());
  try { return run(argc, pointers.data()); } catch (const std::exception& e) { std::cerr << e.what() << '\n'; return 1; }
}
#else
int main(int argc, char** argv) { try { return run(argc, argv); } catch (const std::exception& e) { std::cerr << e.what() << '\n'; return 1; } }
#endif
