#pragma once
#include "../../audio-ipc/wave-file.h"
#include "playback-eq.h"
#include "recording-source.h"
#include <array>
#include <atomic>
#include <cmath>
#include <memory>
#include <thread>
#include <nlohmann/json.hpp>

namespace bb {
class TimelineSource {
 public:
  TimelineSource(const nlohmann::json& track, unsigned rate) {
    key_ = track.contains("recording") ? track.at("recording").dump() : track.contains("path") ? track.at("path").dump() : "silence";
    if (track.contains("recording")) recording_ = std::make_unique<RecordingSource>(track.at("recording"), rate);
    else if (track.contains("path")) wave_ = std::make_unique<WaveReader>(std::filesystem::u8path(track.at("path").get<std::string>()));
    silentRate_ = rate;
  }
  unsigned rate() const { return recording_ ? recording_->rate() : wave_ ? wave_->rate() : silentRate_; }
  const std::string& key() const { return key_; }
  unsigned channels() const { return wave_ ? wave_->channels() : 2; }
  std::uint64_t frames() const { return recording_ ? recording_->frames() : wave_ ? wave_->frames() : 0; }
  unsigned read(std::uint64_t position, float* output, unsigned count) {
    if (recording_) return recording_->read(position, output, count);
    if (wave_) return wave_->read(position, output, count);
    std::fill_n(output, count * 2, 0.f); return count;
  }
 private:
  unsigned silentRate_ = 0; std::string key_; std::unique_ptr<WaveReader> wave_; std::unique_ptr<RecordingSource> recording_;
};
// Decoder/pre-read thread owns files; the device callback owns transport and
// consumes all tracks from the same tagged block. UI timing never seeks audio.
class Timeline {
 public:
  using json = nlohmann::json;
  static constexpr unsigned quantum = 512, capacity = 16, ringSize = capacity + 4, trackLimit = 32;
  Timeline(const json& graph, unsigned rate) : rate_(rate), playbackRate_(graph.value("playbackRate", 1.)), blocks_(std::make_unique<Block[]>(ringSize)) {
    if (!std::isfinite(playbackRate_) || playbackRate_ < .20 || playbackRate_ > 4) throw std::runtime_error("TIMELINE_RATE_INVALID");
    for (const auto& track : graph.at("tracks")) {
      if (tracks_.size() >= trackLimit) throw std::runtime_error("TIMELINE_RESOURCE_LIMIT");
      auto source = std::make_shared<TimelineSource>(track, rate);
      if (source->rate() != rate) throw std::runtime_error("TIMELINE_RATE_MISMATCH");
      duration_ = std::max(duration_, source->frames());
      const auto index = tracks_.size(); ids_.push_back(track.at("id"));
      gains_[index].store(track.value("gain", 1.f)); currentGains_[index] = gains_[index].load();
      tracks_.push_back(std::move(source));
    }
    sources_ = std::make_shared<Sources>(); sources_->tracks = std::move(tracks_); sources_->ids = ids_;
    position_.store(frameOf(graph.value("positionMs", 0.))); requestedPosition_.store(position_.load());
    update(graph);
    for (unsigned t = 0; t < trackLimit; ++t) gainStarts_[t] = gainTargets_[t] = currentGains_[t] = gains_[t].load();
    lastGainRevision_ = gainRevision_.load();
    worker_ = std::thread([this] { prefetch(); });
    // Startup priming is outside the device callback.
    for (unsigned i = 0; i < 2000 && write_.load() == 0 && !failed_.load(); ++i) std::this_thread::sleep_for(std::chrono::milliseconds(1));
    if (!write_.load()) { stop_.store(true); worker_.join(); throw std::runtime_error("TIMELINE_PRIME_FAILED"); }
  }
  ~Timeline() { stop_.store(true); if (worker_.joinable()) worker_.join(); }
  // File opening and ownership changes happen on the control thread. The
  // prefetch thread adopts this immutable snapshot without touching transport.
  void attach(const json& tracks, bool replace = false) {
    auto next = std::make_shared<Sources>(*std::atomic_load(&sources_));
    for (const auto& track : tracks) {
      const auto id = track.at("id").get<std::string>();
      auto found = std::find(ids_.begin(), ids_.end(), id);
      const auto index = unsigned(found - ids_.begin());
      if (index >= trackLimit) throw std::runtime_error("TIMELINE_RESOURCE_LIMIT");
      const auto key = track.contains("recording") ? track.at("recording").dump() : track.at("path").dump();
      if (found != ids_.end() && next->tracks[index]->key() == key) continue;
      auto source = std::make_shared<TimelineSource>(track, rate_);
      if (source->rate() != rate_) throw std::runtime_error("TIMELINE_RATE_MISMATCH");
      if (found == ids_.end()) { ids_.push_back(id); next->tracks.push_back(source); }
      else next->tracks[index] = source;
    }
    // Slots stay stable for queued PCM, but removed tracks must stop reading
    // their file/plugin once the new snapshot has crossed over.
    for (unsigned t = 0; replace && t < ids_.size(); ++t) if (std::none_of(tracks.begin(), tracks.end(), [&](const auto& track) { return track.at("id") == ids_[t]; }))
      next->tracks[t] = std::make_shared<TimelineSource>(json::object(), rate_);
    next->ids = ids_;
    ++next->revision; std::atomic_store(&sources_, next);
  }
  void update(const json& value) {
    if (value.contains("eq")) eq_.configure(value.at("eq"), rate_);
    if (value.contains("masterGain")) master_.store(std::clamp(value.at("masterGain").get<float>(), 0.f, 16.f));
    if (value.contains("tracks")) {
      // An odd revision marks an in-progress control snapshot. Removed tracks
      // retain their source slot, but must no longer contribute to the mix.
      gainRevision_.fetch_add(1, std::memory_order_acq_rel);
      for (auto& gain : gains_) gain.store(0);
      for (const auto& track : value.at("tracks")) for (unsigned i = 0; i < ids_.size(); ++i) if (ids_[i] == track.at("id").get<std::string>()) gains_[i].store(std::clamp(track.value("gain", 1.f), 0.f, 16.f));
      // Old queued blocks keep the old mix until they contain every newly
      // attached source. The callback never waits for the control thread.
      gainSourceRevision_.store(std::atomic_load(&sources_)->revision);
      gainRevision_.fetch_add(1, std::memory_order_release);
    }
    if (value.contains("bpm")) bpm_.store(std::clamp(value.at("bpm").get<double>(), 20., 400.));
    if (value.contains("beatOffsetMs")) beatOffset_.store(value.at("beatOffsetMs").get<double>() / 1000 * rate_ / playbackRate_);
    if (value.contains("metronome")) metronome_.store(value.at("metronome"));
    if (value.contains("metronomeGainDb")) metronomeGain_.store(std::pow(10.f, std::clamp(value.at("metronomeGainDb").get<float>(), -60.f, 12.f) / 20.f));
    if (value.contains("loopStartMs") || value.contains("loopEndMs")) {
      // Control updates can contain only the endpoint that was edited.
      const auto start = value.contains("loopStartMs") ? frameOf(value.at("loopStartMs")) : loopStart_.load();
      const auto end = value.contains("loopEndMs") ? frameOf(value.at("loopEndMs")) : loopEnd_.load();
      const auto clampedEnd = std::min(end, duration_);
      const auto validEnd = clampedEnd > start ? clampedEnd : 0;
      if (start != loopStart_.load() || validEnd != loopEnd_.load()) {
        loopStart_.store(start); loopEnd_.store(validEnd); seek(positionMs());
      }
    }
  }
  void play(unsigned beats = 0) {
    if (ended_.load() || position_.load() >= duration_) seek(loopEnd_.load() ? loopStart_.load() * 1000. / rate_ * playbackRate_ : 0.);
    countIn_.store(std::uint64_t(std::min(8u, beats) * 60. / bpm_.load() / playbackRate_ * rate_));
    ended_.store(false); playing_.store(true);
  }
  void pause() { playing_.store(false); countIn_.store(0); }
  void seek(double milliseconds) { const auto target = std::min(duration_, frameOf(milliseconds)); requestedPosition_.store(target); position_.store(target); generation_.fetch_add(1, std::memory_order_release); ended_.store(false); }
  double positionMs() const { return position_.load() * 1000. / rate_ * playbackRate_; }
  std::uint64_t positionFrames() const { return position_.load(); }
  double tempo() const { return bpm_.load() * playbackRate_; }
  double beatOffsetSeconds() const { return beatOffset_.load() / rate_; }
  bool playing() const { return playing_.load() && !countIn_.load(); }
  void mix(float* output, unsigned frames) noexcept {
    if (!output) return;
    if (!playing_.load()) {
      // Continue retiring obsolete generations during repeated paused seeks.
      auto r = read_.load(std::memory_order_relaxed);
      const auto wanted = generation_.load(std::memory_order_acquire);
      const auto end = write_.load(std::memory_order_acquire);
      if (r != end && blocks_[r % ringSize].generation < wanted) {
        do { ++r; } while (r != end && blocks_[r % ringSize].generation < wanted);
        offset_ = 0;
        read_.store(r, std::memory_order_release);
      }
      return;
    }
    eq_.beginBlock();
    const double bpm = bpm_.load(), beatFrames = rate_ * 60. / bpm / playbackRate_;
    const auto wanted = generation_.load(std::memory_order_acquire);
    const auto master = master_.load();
    const bool click = metronome_.load();
    const double beatOffset = beatOffset_.load();
    unsigned f = 0;
    const auto countIn = countIn_.load();
    if (countIn) {
      const unsigned n = unsigned(std::min<std::uint64_t>(countIn, frames));
      for (; f < n; ++f) addClick(output + f * 2, std::uint64_t(beatFrames * 8) - countIn + f, beatFrames);
      auto remaining = countIn;
      countIn_.compare_exchange_strong(remaining, countIn - n);
    }
    // The callback is the sole consumer. Neither seeks nor the decoder reset
    // its offset or reclaim a slot until the reader has actually released it.
    auto r = read_.load(std::memory_order_relaxed);
    std::array<float, quantum * 2> sum;
    std::array<float, trackLimit> peaks{};
    unsigned measured = 0;
    while (f < frames) {
      if (generation_.load(std::memory_order_acquire) != wanted) break;
      const auto end = write_.load(std::memory_order_acquire);
      while (r != end && blocks_[r % ringSize].generation < wanted) {
        offset_ = 0;
        read_.store(++r, std::memory_order_release);
      }
      if (r == end) { underruns_.fetch_add(1); break; }
      const auto& block = blocks_[r % ringSize];
      if (block.generation != wanted) break;
      if (!block.frames) { playing_.store(false); ended_.store(true); break; }
      const unsigned n = std::min(frames - f, block.frames - offset_);
      const auto revision = gainRevision_.load(std::memory_order_acquire);
      if (!(revision & 1) && revision != lastGainRevision_ && block.sourceRevision >= gainSourceRevision_.load()) {
        std::array<float, trackLimit> targets;
        for (unsigned t = 0; t < trackLimit; ++t) targets[t] = gains_[t].load();
        if (revision == gainRevision_.load(std::memory_order_acquire)) {
          gainStarts_ = currentGains_; gainTargets_ = targets;
          gainFade_ = 0; lastGainRevision_ = revision;
        }
      }
      std::fill_n(sum.data(), n * 2, 0.f);
      // Traverse contiguous stereo samples per track. The common steady-state
      // case has no per-sample atomics, interpolation, or muted-track reads.
      const float step = 1.f / (rate_ * .035f);
      measured = std::max(measured, block.trackCount);
      for (unsigned t = 0; t < block.trackCount; ++t) {
        const auto* src = block.samples[t].data() + offset_ * 2;
        const float target = gainTargets_[t];
        float peak = 0;
        if (gainFade_ >= 1 || gainStarts_[t] == target) {
          currentGains_[t] = target;
          if (target == 0) continue;
          for (unsigned i = 0; i < 2 * n; ++i) sum[i] += src[i] * target;
          // The decoded peak is exact for a whole block at constant gain.
          // Smaller callbacks must only report the part they actually played.
          if (n == block.frames) peak = block.peaks[t];
          else for (unsigned i = 0; i < 2 * n; ++i) peak = std::max(peak, std::abs(src[i]));
          peak *= target;
        } else {
          const float delta = target - gainStarts_[t];
          for (unsigned i = 0; i < n; ++i) {
            const float g = gainStarts_[t] + delta * std::min(1.f, gainFade_ + (i + 1) * step);
            const float left = src[2*i] * g, right = src[2*i+1] * g;
            sum[2*i] += left; sum[2*i+1] += right;
            peak = std::max(peak, std::max(std::abs(left), std::abs(right)));
            currentGains_[t] = g;
          }
        }
        peaks[t] = std::max(peaks[t], peak);
      }
      gainFade_ = std::min(1.f, gainFade_ + n * step);
      if (lastGeneration_ != wanted) { fade_ = 0; lastGeneration_ = wanted; }
      for (unsigned i = 0; i < n; ++i, ++f) {
        currentMaster_ += std::clamp(master - currentMaster_, -.002f, .002f);
        float left = sum[2*i], right = sum[2*i+1];
        eq_.sample(left, right);
        fade_ = std::min(1.f, fade_ + 1.f / 128);
        output[f * 2] += left * currentMaster_ * fade_; output[f * 2 + 1] += right * currentMaster_ * fade_;
        if (click) addClick(output + f * 2, double(block.position + offset_ + i) - beatOffset, beatFrames);
      }
      offset_ += n;
      if (generation_.load(std::memory_order_acquire) == wanted) {
        const auto end = block.position + offset_;
        position_.store(end, std::memory_order_relaxed);
        if (end == loopEnd_.load(std::memory_order_relaxed)) wraps_.fetch_add(1, std::memory_order_relaxed);
      }
      if (offset_ == block.frames) {
        for (unsigned t = 0; t < block.trackCount; ++t)
          levels_[t].store(block.peaks[t] * currentGains_[t], std::memory_order_relaxed);
        offset_ = 0; read_.store(++r, std::memory_order_release);
      }
    }
    // Only this callback raises peaks. The meter thread drains them at 30 Hz.
    for (unsigned t = 0; t < measured; ++t) {
      if (peaks[t] > trackPeaks_[t].load(std::memory_order_relaxed)) trackPeaks_[t].store(peaks[t], std::memory_order_relaxed);
    }
  }
  json state(bool drainPeaks = false) {
    const auto sources = std::atomic_load(&sources_);
    json levels = json::object(), peaks = json::object();
    const bool active = playing();
    for (unsigned t = 0; t < sources->ids.size(); ++t) {
      const auto& id = sources->ids[t];
      levels[id] = active ? levels_[t].load(std::memory_order_relaxed) : 0.f;
      peaks[id] = drainPeaks ? trackPeaks_[t].exchange(0) : trackPeaks_[t].load();
    }
    return {{"levels", std::move(levels)}, {"trackPeaks", std::move(peaks)}, {"positionMs", positionMs()}, {"playing", playing_.load()}, {"ended", ended_.load()}, {"generation", generation_.load()}, {"wraps", wraps_.load()},
    {"countInRemaining", unsigned(std::ceil(countIn_.load() / (rate_ * 60. / bpm_.load() / playbackRate_)))}, {"underruns", underruns_.load()},
    {"sourceRevision", preparedSourceRevision_.load()}, {"requestedSourceRevision", sources->revision}, {"error", failed_.load() ? "TIMELINE_READ_FAILED" : ""}}; }
 private:
  struct Sources { std::vector<std::string> ids; std::vector<std::shared_ptr<TimelineSource>> tracks; unsigned revision = 0; };
  struct Block { std::array<float, trackLimit> peaks{}; std::uint64_t generation = 0, position = 0; unsigned frames = 0, trackCount = 0, sourceRevision = 0; std::array<std::array<float, quantum * 2>, trackLimit> samples{}; };
  std::uint64_t frameOf(double ms) const { return std::uint64_t(std::max(0., ms) / 1000 * rate_ / playbackRate_); }
  void addClick(float* output, double position, double beatFrames) const noexcept {
    double phase = std::fmod(position, beatFrames);
    if (phase < 0) phase += beatFrames;
    const auto clickFrames = rate_ / 80.;
    if (phase < clickFrames) {
      const auto beat = std::int64_t(std::floor(position / beatFrames));
      const auto beatMod = (beat % 4 + 4) % 4;
      const float click = float(std::sin(2 * 3.141592653589793 * (beatMod ? 1080 : 1560) * phase / rate_) * (1 - phase / clickFrames) * .18f * metronomeGain_.load());
      output[0] += click; output[1] += click;
    }
  }
  void prefetch() noexcept {
    AudioThreadPriority priority;
    std::uint64_t generation = 0, position = 0, first = 0; bool eof = false; std::array<float, quantum * 2> scratch{};
    std::shared_ptr<Sources> previous;
    std::array<std::shared_ptr<TimelineSource>, trackLimit> fading{};
    std::array<unsigned, trackLimit> fadeFrames{};
    std::array<float, quantum * 2> oldAudio{};
    try { while (!stop_.load()) {
      const auto desired = generation_.load(std::memory_order_acquire);
      if (generation != desired) {
        generation = desired; position = requestedPosition_.load(); eof = false;
        first = write_.load(std::memory_order_relaxed);
      }
      const auto w = write_.load(std::memory_order_relaxed), r = read_.load(std::memory_order_acquire);
      // Reserve four slots for a seek even if the paused queue is full.
      if (w - r >= ringSize || (w - r >= capacity && w - first >= 4) || eof) { std::this_thread::sleep_for(std::chrono::milliseconds(1)); continue; }
      const auto loopEnd = loopEnd_.load(); if (loopEnd && position >= loopEnd) position = loopStart_.load();
      auto& block = blocks_[w % ringSize]; block.generation = generation; block.position = position;
      const auto end = loopEnd ? std::min(loopEnd, duration_) : duration_;
      block.frames = unsigned(std::min<std::uint64_t>(quantum, position < end ? end - position : 0));
      const auto sources = std::atomic_load(&sources_);
      if (previous != sources) {
        for (unsigned t = 0; t < sources->tracks.size(); ++t) {
          if (previous && t < previous->tracks.size() && previous->tracks[t] != sources->tracks[t]) {
            fading[t] = previous->tracks[t]; fadeFrames[t] = 0;
          }
        }
        previous = sources;
      }
      block.trackCount = unsigned(sources->tracks.size()); block.sourceRevision = sources->revision;
      for (unsigned t = 0; t < block.trackCount; ++t) {
        const auto& source = sources->tracks[t];
        if (source->channels() == 2) source->read(position, block.samples[t].data(), block.frames);
        else {
          source->read(position, scratch.data(), block.frames);
          for (unsigned f = 0; f < block.frames; ++f) block.samples[t][2*f] = block.samples[t][2*f+1] = scratch[f];
        }
        if (fading[t]) {
          fading[t]->read(position, oldAudio.data(), block.frames);
          for (unsigned f = 0; f < block.frames; ++f) {
            const float blend = std::min(1.f, ++fadeFrames[t] / (rate_ * .035f));
            for (unsigned c = 0; c < 2; ++c) {
              const float old = oldAudio[f * fading[t]->channels() + std::min(c, fading[t]->channels() - 1)];
              block.samples[t][f * 2 + c] = old + (block.samples[t][f * 2 + c] - old) * blend;
            }
          }
          if (fadeFrames[t] >= rate_ * .035f) fading[t].reset();
        }
        // Analyse the decoded waveform off the callback. Publish the meter only
        // when this block reaches the output, after applying the fader gain.
        float peak = 0;
        for (unsigned i = 0; i < block.frames * 2; ++i) peak = std::max(peak, std::abs(block.samples[t][i]));
        block.peaks[t] = peak;
      }
      if (std::none_of(fading.begin(), fading.end(), [](const auto& source) { return bool(source); })) preparedSourceRevision_.store(sources->revision);
      if (generation_.load(std::memory_order_acquire) != generation) continue;
      position += block.frames; eof = !block.frames; write_.store(w + 1, std::memory_order_release);
    } } catch (...) { failed_.store(true); playing_.store(false); }
  }
  unsigned rate_; double playbackRate_; std::uint64_t duration_ = 0;
  PlaybackEq eq_;
  std::vector<std::shared_ptr<TimelineSource>> tracks_; std::vector<std::string> ids_;
  std::shared_ptr<Sources> sources_;
  std::unique_ptr<Block[]> blocks_; std::thread worker_;
  std::array<std::atomic<float>, trackLimit> levels_{}, gains_{}; std::array<float, trackLimit> currentGains_{};
  std::array<std::atomic<float>, trackLimit> trackPeaks_{};
  std::array<float, trackLimit> gainStarts_{}, gainTargets_{};
  std::atomic<unsigned> gainRevision_{0}, gainSourceRevision_{0}; unsigned lastGainRevision_ = 0; float gainFade_ = 1;
  std::atomic<unsigned> preparedSourceRevision_{0};
  std::atomic<std::uint64_t> read_{0}, write_{0}, position_{0}, requestedPosition_{0}, generation_{1}, loopStart_{0}, loopEnd_{0}, countIn_{0}, wraps_{0}, underruns_{0};
  std::atomic<bool> stop_{false}, playing_{false}, ended_{false}, failed_{false}, metronome_{false};
  std::atomic<float> master_{1}, metronomeGain_{1.f}; std::atomic<double> bpm_{120}, beatOffset_{0};
  unsigned offset_ = 0; std::uint64_t lastGeneration_ = 0; float currentMaster_ = 1, fade_ = 0;
};
}
