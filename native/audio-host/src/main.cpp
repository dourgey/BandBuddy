#include "../../audio-ipc/worker-wait.h"
#include "../../audio-ipc/denormal-scope.h"
#include <RtAudio.h>
#include <nlohmann/json.hpp>
#include <signalsmith-stretch/signalsmith-stretch.h>

#ifdef BANDBUDDY_PORTAUDIO_WASAPI
#include <portaudio.h>
#include <pa_win_wasapi.h>
#include <mmdeviceapi.h>
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "loopback-output.h"
#include "effects.h"
#include "arsenal-analysis.h"
#include "realtime-safety.h"
#include "input-clock.h"
#include "../../audio-ipc/shared-audio.h"
#include "timeline.h"
#include "lan-pcm.h"

using json = nlohmann::json;
namespace fs = std::filesystem;

namespace {
fs::path pathFromUtf8(const std::string& text) {
  auto value = fs::path(std::u8string(text.begin(), text.end()));
#ifdef _WIN32
  value = fs::absolute(value).lexically_normal();
  const auto native = value.native();
  if (native.size() >= 240 && native.rfind(L"\\\\?\\", 0) != 0) {
    return native.rfind(L"\\\\", 0) == 0
      ? fs::path(L"\\\\?\\UNC\\" + native.substr(2))
      : fs::path(L"\\\\?\\" + native);
  }
#endif
  return value;
}

constexpr double kPi = 3.14159265358979323846;
std::mutex outputMutex;

std::int64_t steadyNowNs() {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(
    std::chrono::steady_clock::now().time_since_epoch()).count();
}

void storeMaximum(std::atomic<float>& target, float value) {
  auto current = target.load(std::memory_order_relaxed);
  while (current < value
      && !target.compare_exchange_weak(current, value, std::memory_order_relaxed, std::memory_order_relaxed)) {}
}

std::string encodeMessage(const json& value) {
  // Driver-provided text must never prevent an entire RPC response from being
  // delivered. Preserve valid Unicode and replace malformed byte sequences.
  return value.dump(-1, ' ', false, json::error_handler_t::replace);
}

void emit(const json& value) {
  std::lock_guard lock(outputMutex);
  std::cout << encodeMessage(value) << '\n' << std::flush;
}

void putU16(std::ostream& out, std::uint16_t value) {
  const char bytes[2] = {static_cast<char>(value & 0xff), static_cast<char>((value >> 8) & 0xff)};
  out.write(bytes, 2);
}

void putU32(std::ostream& out, std::uint32_t value) {
  const char bytes[4] = {
    static_cast<char>(value & 0xff), static_cast<char>((value >> 8) & 0xff),
    static_cast<char>((value >> 16) & 0xff), static_cast<char>((value >> 24) & 0xff)
  };
  out.write(bytes, 4);
}

std::uint16_t getU16(const char* bytes) {
  return static_cast<std::uint16_t>(static_cast<unsigned char>(bytes[0])) |
    static_cast<std::uint16_t>(static_cast<unsigned char>(bytes[1]) << 8);
}

std::uint32_t getU32(const char* bytes) {
  return static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[0])) |
    (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[1])) << 8) |
    (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[2])) << 16) |
    (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[3])) << 24);
}

struct WaveData {
  unsigned sampleRate = 0;
  unsigned channels = 0;
  std::vector<float> samples;
};

class FloatRing {
 public:
  explicit FloatRing(std::size_t capacity) : data_(capacity + 1) {}
  bool push(const float* source, std::size_t count) {
    auto write = write_.load(std::memory_order_relaxed);
    const auto read = read_.load(std::memory_order_acquire);
    const auto free = read > write ? read - write - 1 : data_.size() - write + read - 1;
    if (count > free) return false;
    const auto first = std::min(count, data_.size() - write);
    std::copy_n(source, first, data_.data() + write); std::copy_n(source + first, count - first, data_.data());
    write = (write + count) % data_.size();
    write_.store(write, std::memory_order_release);
    return true;
  }
  std::size_t pop(float* target, std::size_t maximum) {
    auto read = read_.load(std::memory_order_relaxed);
    const auto write = write_.load(std::memory_order_acquire);
    const auto available = write >= read ? write - read : data_.size() - read + write;
    const auto count = std::min(maximum, available);
    const auto first = std::min(count, data_.size() - read);
    std::copy_n(data_.data() + read, first, target); std::copy_n(data_.data(), count - first, target + first);
    read = (read + count) % data_.size();
    read_.store(read, std::memory_order_release);
    return count;
  }
  bool empty() const { return read_.load(std::memory_order_acquire) == write_.load(std::memory_order_acquire); }
  std::size_t available() const {const auto r=read_.load(std::memory_order_acquire),w=write_.load(std::memory_order_acquire);return w>=r?w-r:data_.size()-r+w;}
 private:
  std::vector<float> data_;
  std::atomic<std::size_t> read_{0};
  std::atomic<std::size_t> write_{0};
};

class WaveStream {
 public:
  explicit WaveStream(const fs::path& path, unsigned rawRate = 0, std::uint64_t rawFrames = 0) {
    stream_.open(path, std::ios::binary);
    if (!stream_) throw std::runtime_error("BACKING_OPEN_FAILED");
    if (rawRate) {
      if (rawRate < 8000 || rawRate > 192000 || !rawFrames || rawFrames > std::uint64_t(rawRate) * 86400) throw std::runtime_error("BACKING_PCM_CONFIG");
      growing_ = true; sourcePath_ = path; sampleRate_ = rawRate; channels_ = 2;
      totalFrames_ = rawFrames; totalSamples_ = rawFrames * channels_; bufferFrames_ = rawRate;
      ring_ = std::make_unique<FloatRing>(bufferFrames_ * channels_);
      const auto count = std::min<std::uint64_t>(totalSamples_, std::uint64_t((rawRate + 3) / 4) * channels_);
      std::vector<float> prime(count);
      stream_.read(reinterpret_cast<char*>(prime.data()), count * sizeof(float));
      if (stream_.gcount() != std::streamsize(count * sizeof(float)) || !ring_->push(prime.data(), count)) throw std::runtime_error("BACKING_STREAM_PRIME_FAILED");
      loadedSamples_ = count;
      worker_ = std::thread([this] { run(); });
      return;
    }
    char header[12]{};
    stream_.read(header, sizeof(header));
    if ((std::memcmp(header, "RIFF", 4) != 0 && std::memcmp(header, "RF64", 4) != 0) || std::memcmp(header + 8, "WAVE", 4) != 0) {
      throw std::runtime_error("BACKING_WAV_INVALID");
    }
    std::uint16_t format = 0;
    std::uint16_t bits = 0;
    std::uint64_t dataBytes = 0;
    std::uint64_t extendedDataBytes = 0;
    std::streampos dataOffset = 0;
    while (stream_) {
      char chunk[8]{};
      stream_.read(chunk, sizeof(chunk));
      if (stream_.gcount() != sizeof(chunk)) break;
      const auto size = getU32(chunk + 4);
      if (std::memcmp(chunk, "ds64", 4) == 0) {
        if (size < 28 || size > 65536) throw std::runtime_error("BACKING_DS64_INVALID");
        std::vector<char> ds(size); stream_.read(ds.data(), size); extendedDataBytes = bb::wave64(ds.data() + 8);
        continue;
      }
      if (std::memcmp(chunk, "fmt ", 4) == 0) {
        if (size > 65536) throw std::runtime_error("BACKING_FMT_TOO_LARGE");
        std::vector<char> fmt(size);
        stream_.read(fmt.data(), static_cast<std::streamsize>(size));
        if (fmt.size() < 16) throw std::runtime_error("BACKING_WAV_INVALID");
        format = getU16(fmt.data());
        channels_ = getU16(fmt.data() + 2);
        sampleRate_ = getU32(fmt.data() + 4);
        bits = getU16(fmt.data() + 14);
        // FFmpeg writes stereo float WAV as WAVE_FORMAT_EXTENSIBLE. Accept
        // its IEEE-float subtype as well as the classic format-3 header.
        constexpr unsigned char floatSubtype[16] = {
          3, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113
        };
        if (format == 0xfffe && fmt.size() >= 40 && getU16(fmt.data() + 16) >= 22
            && getU16(fmt.data() + 18) == 32
            && std::memcmp(fmt.data() + 24, floatSubtype, sizeof(floatSubtype)) == 0) {
          format = 3;
        }
      } else if (std::memcmp(chunk, "data", 4) == 0) {
        dataOffset = stream_.tellg();
        dataBytes = size == 0xffffffffu && extendedDataBytes ? extendedDataBytes : size;
        break;
      } else {
        stream_.seekg(size + (size & 1u), std::ios::cur);
      }
    }
    if (format != 3 || bits != 32 || channels_ == 0 || sampleRate_ == 0 || dataBytes == 0 || dataOffset <= 0) {
      throw std::runtime_error("BACKING_WAV_FORMAT_UNSUPPORTED");
    }
    if (std::uint64_t(dataOffset) + dataBytes > fs::file_size(path)) throw std::runtime_error("BACKING_EARLY_EOF");
    totalSamples_ = dataBytes / sizeof(float);
    totalFrames_ = totalSamples_ / channels_;
    bufferFrames_ = static_cast<std::size_t>(sampleRate_) * 10;
    ring_ = std::make_unique<FloatRing>(bufferFrames_ * channels_);
    stream_.clear();
    stream_.seekg(dataOffset);

    // Prime one second synchronously before opening the realtime stream. The
    // remaining file is read by the bounded producer below.
    const auto primeSamples = std::min<std::uint64_t>(
      totalSamples_,
      static_cast<std::uint64_t>(sampleRate_) * channels_
    );
    std::vector<float> prime(static_cast<std::size_t>(primeSamples));
    stream_.read(
      reinterpret_cast<char*>(prime.data()),
      static_cast<std::streamsize>(prime.size() * sizeof(float))
    );
    const auto primed = static_cast<std::size_t>(stream_.gcount()) / sizeof(float);
    if (primed == 0 || !ring_->push(prime.data(), primed)) throw std::runtime_error("BACKING_STREAM_PRIME_FAILED");
    loadedSamples_ = primed;
    worker_ = std::thread([this] { run(); });
  }

  ~WaveStream() { close(); }
  WaveStream(const WaveStream&) = delete;
  WaveStream& operator=(const WaveStream&) = delete;

  unsigned sampleRate() const { return sampleRate_; }
  unsigned channels() const { return channels_; }
  std::uint64_t totalFrames() const { return totalFrames_; }
  std::size_t bufferFrames() const { return bufferFrames_; }

  std::size_t read(float* target, std::size_t maximum) {
    return ring_->pop(target, maximum);
  }
  bool healthy() const { return !failed_.load(); }

  void close() {
    if (closed_.exchange(true)) return;
    cv_.notify_all();
    if (worker_.joinable()) worker_.join();
    stream_.close();
  }

 private:
  void run() {
    std::vector<float> block(16384);
    while (!closed_.load() && loadedSamples_ < totalSamples_) {
      auto requested = static_cast<std::size_t>(
        std::min<std::uint64_t>(block.size(), totalSamples_ - loadedSamples_)
      );
      if (growing_) {
        std::error_code error; const auto bytes = fs::file_size(sourcePath_, error);
        if (error) { failed_.store(true); break; }
        // A producer may be between partial writes. Read only complete frames.
        const auto available = bytes / (channels_ * sizeof(float)) * channels_;
        if (available <= loadedSamples_) {
          std::unique_lock lock(waitMutex_); cv_.wait_for(lock, std::chrono::milliseconds(2)); continue;
        }
        requested = std::min<std::uint64_t>(requested, available - loadedSamples_);
        stream_.clear(); stream_.seekg(loadedSamples_ * sizeof(float));
      }
      stream_.read(
        reinterpret_cast<char*>(block.data()),
        static_cast<std::streamsize>(requested * sizeof(float))
      );
      const auto count = static_cast<std::size_t>(stream_.gcount()) / sizeof(float);
      if (count == 0) { failed_.store(true); break; }
      while (!closed_.load() && !ring_->push(block.data(), count)) {
        std::unique_lock lock(waitMutex_);
        cv_.wait_for(lock, std::chrono::milliseconds(4));
      }
      if (!closed_.load()) loadedSamples_ += count;
    }
  }

  std::ifstream stream_;
  fs::path sourcePath_;
  bool growing_ = false;
  std::unique_ptr<FloatRing> ring_;
  std::thread worker_;
  std::condition_variable cv_;
  std::mutex waitMutex_;
  std::atomic<bool> closed_{false};
  std::atomic<bool> failed_{false};
  unsigned sampleRate_ = 0;
  unsigned channels_ = 0;
  std::uint64_t totalSamples_ = 0;
  std::uint64_t totalFrames_ = 0;
  std::uint64_t loadedSamples_ = 0;
  std::size_t bufferFrames_ = 0;
};

class WaveWriter {
 public:
  WaveWriter(const fs::path& path, unsigned sampleRate, unsigned channels, bool longCapture = false)
    : path_(path), sampleRate_(sampleRate), channels_(channels), ring_(static_cast<std::size_t>(sampleRate) * channels * 10), longCapture_(longCapture) {
    fs::create_directories(path.parent_path());
    stream_.open(path, std::ios::binary | std::ios::trunc);
    if (!stream_) throw std::runtime_error("CAPTURE_OPEN_FAILED");
    writeHeader(0);
    stream_.flush();
    if (!stream_) throw std::runtime_error("CAPTURE_WRITE_FAILED");
    worker_ = std::thread([this] { run(); });
  }
  ~WaveWriter() { close(); }
  bool write(const float* samples, std::size_t count) {
    if(failed_.load())return false;
    if (!ring_.push(samples, count)) return false;
    return true;
  }
  void close() {
    if (closed_.exchange(true)) return;
    cv_.notify_all();
    if (worker_.joinable()) worker_.join();
    stream_.seekp(0); writeHeader(samplesWritten_ * sizeof(float)); stream_.flush(); stream_.close();
    if (!stream_) failed_.store(true);
  }
  std::uint64_t framesWritten() const { return samplesWritten_ / channels_; }
  bool healthy() const {return !failed_.load();}
 private:
  void writeHeader(std::uint64_t dataBytes64) {
    if (longCapture_) { bb::writeWaveHeader(stream_, sampleRate_, channels_, dataBytes64); return; }
    const auto dataBytes = static_cast<std::uint32_t>(std::min<std::uint64_t>(dataBytes64, 0xffffffffu - 44));
    stream_.write("RIFF", 4); putU32(stream_, 36 + dataBytes); stream_.write("WAVE", 4);
    stream_.write("fmt ", 4); putU32(stream_, 16); putU16(stream_, 3); putU16(stream_, static_cast<std::uint16_t>(channels_));
    putU32(stream_, sampleRate_); putU32(stream_, sampleRate_ * channels_ * sizeof(float));
    putU16(stream_, static_cast<std::uint16_t>(channels_ * sizeof(float))); putU16(stream_, 32);
    stream_.write("data", 4); putU32(stream_, dataBytes);
  }
  void run() {
    std::vector<float> block(16384);
    while (!closed_.load() || !ring_.empty()) {
      const auto count = ring_.pop(block.data(), block.size());
      if (count) { stream_.write(reinterpret_cast<const char*>(block.data()), static_cast<std::streamsize>(count * sizeof(float)));if(!stream_){failed_.store(true);break;} samplesWritten_ += count; }
      else { std::unique_lock lock(waitMutex_); cv_.wait_for(lock, std::chrono::milliseconds(20)); }
    }
  }
  fs::path path_;
  unsigned sampleRate_;
  unsigned channels_;
  FloatRing ring_;
  std::ofstream stream_;
  std::thread worker_;
  std::condition_variable cv_;
  std::mutex waitMutex_;
  std::atomic<bool> closed_{false};
  std::atomic<bool> failed_{false};
  std::uint64_t samplesWritten_ = 0;
  bool longCapture_ = false;
};

struct InterleavedChannels {
  struct Channel {
    float* samples;
    std::size_t frameOffset;
    unsigned channels;
    float& operator[](int frame) const {
      return samples[(frameOffset + static_cast<std::size_t>(frame)) * channels];
    }
  };

  std::vector<float>& samples;
  unsigned channels;
  std::size_t frameOffset = 0;
  Channel operator[](int channel) {
    return Channel{samples.data() + channel, frameOffset, channels};
  }
};

WaveData readFloatWaveFile(const fs::path& path) {
  WaveStream stream(path);
  if (stream.totalFrames() > std::numeric_limits<std::size_t>::max() / stream.channels()) {
    throw std::runtime_error("PITCH_INPUT_TOO_LARGE");
  }
  WaveData result{stream.sampleRate(), stream.channels(),
    std::vector<float>(static_cast<std::size_t>(stream.totalFrames()) * stream.channels())};
  std::size_t offset = 0;
  while (offset < result.samples.size()) {
    const auto read = stream.read(result.samples.data() + offset, result.samples.size() - offset);
    if (read == 0) {
      if (!stream.healthy()) throw std::runtime_error("BACKING_EARLY_EOF");
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
      continue;
    }
    offset += read;
  }
  stream.close();
  return result;
}

WaveData pitchShiftSamples(WaveData input, int semitones) {
  using Stretch = signalsmith::stretch::SignalsmithStretch<float>;
  if (input.sampleRate == 0 || input.channels == 0 || input.samples.empty()) {
    throw std::runtime_error("PITCH_INPUT_EMPTY");
  }
  const auto outputFramesSize = input.samples.size() / input.channels;
  if (outputFramesSize > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
    throw std::runtime_error("PITCH_INPUT_TOO_LONG");
  }
  const auto outputFrames = static_cast<int>(outputFramesSize);
  WaveData output{input.sampleRate, input.channels,
    std::vector<float>(outputFramesSize * input.channels, 0.0f)};

  Stretch stretch;
  stretch.presetDefault(static_cast<int>(input.channels), input.sampleRate);
  stretch.setTransposeSemitones(semitones, 8000.0 / input.sampleRate);
  stretch.setFormantSemitones(0, true);
  stretch.setFormantBase(0);

  const auto seekLength = stretch.outputSeekLength(1);
  const auto outputIndex = std::max(0, outputFrames - stretch.intervalSamples());
  const auto outputPosition = outputIndex + stretch.outputLatency();
  const auto inputIndex = outputPosition + stretch.inputLatency();
  const auto paddedFrames = std::max(inputIndex, seekLength);
  input.samples.resize(static_cast<std::size_t>(paddedFrames) * input.channels, 0.0f);

  InterleavedChannels inputView{input.samples, input.channels};
  InterleavedChannels outputView{output.samples, output.channels};
  stretch.outputSeek(inputView, seekLength);
  if (outputIndex > 0) {
    inputView.frameOffset = static_cast<std::size_t>(seekLength);
    stretch.process(inputView, inputIndex - seekLength, outputView, outputIndex);
  }
  outputView.frameOffset = static_cast<std::size_t>(outputIndex);
  stretch.flush(outputView, outputFrames - outputIndex);
  return output;
}

void writeFloatWaveFile(const fs::path& path, const WaveData& data) {
  WaveWriter writer(path, data.sampleRate, data.channels);
  constexpr std::size_t blockSamples = 16384;
  std::size_t offset = 0;
  while (offset < data.samples.size()) {
    const auto count = std::min(blockSamples, data.samples.size() - offset);
    if (!writer.write(data.samples.data() + offset, count)) {
      if (!writer.healthy()) throw std::runtime_error("CAPTURE_WRITE_FAILED");
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
      continue;
    }
    offset += count;
  }
  writer.close();
  if (!writer.healthy()) throw std::runtime_error("CAPTURE_WRITE_FAILED");
}

json pitchShiftFile(const fs::path& inputPath, const fs::path& outputPath, int semitones) {
  if (semitones < -12 || semitones > 12) throw std::runtime_error("PITCH_SEMITONES_OUT_OF_RANGE");
  auto input = readFloatWaveFile(inputPath);
  const auto sampleRate = input.sampleRate;
  const auto channels = input.channels;
  auto output = pitchShiftSamples(std::move(input), semitones);
  writeFloatWaveFile(outputPath, output);
  return {{"frames", output.samples.size() / output.channels}, {"sampleRate", sampleRate},
    {"channels", channels}, {"semitones", semitones}};
}

std::string backendName(RtAudio::Api api, bool exclusive = false) {
  switch (api) {
    case RtAudio::WINDOWS_ASIO: return "asio";
    case RtAudio::WINDOWS_WASAPI: return exclusive ? "wasapi-exclusive" : "wasapi-shared";
    case RtAudio::MACOSX_CORE: return "coreaudio";
    default: return "unsupported";
  }
}

RtAudio::Api backendApi(const std::string& backend) {
  if (backend == "asio") return RtAudio::WINDOWS_ASIO;
  if (backend == "wasapi-exclusive" || backend == "wasapi-shared") return RtAudio::WINDOWS_WASAPI;
  if (backend == "coreaudio") return RtAudio::MACOSX_CORE;
#ifdef _WIN32
  return RtAudio::WINDOWS_WASAPI;
#else
  return RtAudio::MACOSX_CORE;
#endif
}

std::string deviceId(const std::string& backend, unsigned runtimeId, std::string_view name) {
  // RtAudio and PortAudio expose process-local numeric indexes. Add a stable
  // fingerprint so a disconnected device cannot silently hand its old index to
  // a different interface after the next hardware refresh.
  std::uint64_t fingerprint = 14695981039346656037ull;
  for (const auto byte : name) {
    fingerprint ^= static_cast<unsigned char>(byte);
    fingerprint *= 1099511628211ull;
  }
  std::ostringstream value;
  value << backend << ':' << runtimeId << ':' << std::hex << std::setw(16) << std::setfill('0') << fingerprint;
  return value.str();
}

std::optional<unsigned> parseDeviceId(const std::string& value) {
  const auto start = value.find(':');
  if (start == std::string::npos || start + 1 >= value.size()) return std::nullopt;
  const auto end = value.find(':', start + 1);
  const auto runtimeId = value.substr(start + 1, end == std::string::npos ? std::string::npos : end - start - 1);
  try {
    std::size_t parsed = 0;
    const auto result = std::stoul(runtimeId, &parsed);
    if (parsed != runtimeId.size() || result > std::numeric_limits<unsigned>::max()) return std::nullopt;
    return static_cast<unsigned>(result);
  } catch (...) {
    return std::nullopt;
  }
}

struct Session {
  std::unique_ptr<bb::Timeline> timeline;
  std::atomic<bb::Timeline*> activeTimeline{nullptr};
  std::atomic<unsigned> timelineReaders{0};
  std::unique_ptr<bb::ipc::Client> plugin;
  std::atomic<bb::ipc::Client*> activePlugin{nullptr};
  std::atomic<unsigned> pluginReaders{0};
  bb::OutputSafety diagnostics;
  std::unique_ptr<bb::InputClockBridge> inputClock;
  std::vector<float> synchronizedInput;
  std::atomic<double> inputAdcSeconds{0}, outputDacSeconds{0};
  std::unique_ptr<RtAudio> audio;
  std::unique_ptr<RtAudio> inputAudio;
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
  PaStream* paAudio = nullptr;
  PaStream* paInputAudio = nullptr;
  bool portAudio = false;
  unsigned inputFirstChannel = 0;
  unsigned deviceInputChannels = 0;
  std::vector<float> mappedInput;
#endif
  WaveData backing;
  std::unique_ptr<WaveStream> backingStream;
  std::vector<float> backingScratch;
  std::unique_ptr<WaveWriter> writer;
  unsigned inputSampleRate = 48000;
  unsigned sampleRate = 0;
  unsigned bufferFrames = 0;
  unsigned inputBufferFrames = 0;
  unsigned inputChannels = 0;
  unsigned outputChannels = 2;
  double playbackRate = 1;
  double startPositionMs = 0;
  double endPositionMs = 0;
  double bpm = 120;
  double beatOffsetMs = 0;
  unsigned countInBeats = 0;
  bool metronome = false;
  std::atomic<bool> monitor{false};
  std::atomic<int> monitorMode{0};
  bb::Effects* effects = nullptr;
  std::atomic<bb::Effects*> publishedEffects{nullptr};
  std::atomic<bool> graphSwapping{false};
  bb::Effects* fadingEffects = nullptr;
  unsigned fadeRemaining = 0;
  std::atomic<bb::Effects*> pendingEffects{nullptr}, retiredEffects{nullptr};
  std::vector<float> effectsScratch;
  std::vector<float> fadeScratch, loopScratch;
  std::atomic<unsigned> quickReaders{0};
  std::atomic<WaveWriter*> quickWriter{nullptr};
  std::atomic<WaveData*> quickLoop{nullptr};
  std::atomic<std::uint64_t> quickFrames{0},loopCursor{0};
  FloatRing tunerRing{16384};std::array<float,2048> tunerWindow{};unsigned tunerCount=0,tunerDecimate=0;float tunerLow=0;
  std::atomic<bool> tunerEnabled{false};std::atomic<float> pitchHz{0},dspLoad{0};
  struct PcmBus {FloatRing ring{192000};ArsenalPcmConverter converter;std::atomic<bool> enabled{false},clear{false};bool started=false;};
  std::array<PcmBus,8> pcmBuses;
  std::vector<float> pcmScratch=std::vector<float>(524288);std::atomic<unsigned> pcmUnderruns{0};
  std::atomic<float> outputPeak{0};
  std::atomic<float> monitorGain{0};
  float currentMonitorGain = 0;
  bool testing = false;
  bool splitDevices = false;
  bool asioCallback = false;
  std::atomic<bool> callbackRealtimePriority{false};
  std::atomic<std::uint64_t> callbackFrames{0};
  std::atomic<std::uint64_t> outputClockFrames{0};
  std::atomic<std::uint64_t> transportFrames{0};
  std::atomic<std::uint64_t> inputFrames{0};
  std::atomic<std::uint64_t> inputStartTransportFrames{std::numeric_limits<std::uint64_t>::max()};
  std::atomic<std::int64_t> outputTransportStartNs{0};
  std::atomic<std::int64_t> inputCaptureStartNs{0};
  std::atomic<std::int64_t> outputTransportEndNs{0};
  std::atomic<unsigned> xruns{0};
  std::atomic<bool> recording{false};
  std::atomic<bool> paused{false};
  std::atomic<bool> finished{false};
  std::atomic<bool> stopRequested{false};
  std::atomic<int> errorType{RTAUDIO_NO_ERROR};
  std::atomic<bool> writeOverflow{false};
  std::atomic<bool> backingUnderflow{false};
  std::thread simulator;
  unsigned simulateXrunEveryCallbacks = 0;
  double simulateInputClockPpm = 0;
  double simulateTimeScale = 1;
  std::array<std::atomic<float>, 2> peak{{0.0f, 0.0f}};
  std::array<std::atomic<float>, 2> rms{{0.0f, 0.0f}};
  std::atomic<bool> clipped{false};
  ~Session() {
    stopRequested.store(true);
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    if (paAudio) {
      if (Pa_IsStreamActive(paAudio) > 0) Pa_AbortStream(paAudio);
      Pa_CloseStream(paAudio);
      paAudio = nullptr;
    }
    if (paInputAudio) {
      if (Pa_IsStreamActive(paInputAudio) > 0) Pa_AbortStream(paInputAudio);
      Pa_CloseStream(paInputAudio);
      paInputAudio = nullptr;
    }
#endif
    try { if (audio && audio->isStreamRunning()) audio->abortStream(); } catch (...) {}
    try { if (inputAudio && inputAudio->isStreamRunning()) inputAudio->abortStream(); } catch (...) {}
    if (simulator.joinable()) simulator.join();
    if (writer) writer->close();
    delete effects; delete fadingEffects; delete pendingEffects.load(); delete retiredEffects.load();
    delete quickWriter.load(); delete quickLoop.load();
  }
  std::uint64_t countInFrames() const {
    return countInBeats > 0 ? static_cast<std::uint64_t>(std::llround(countInBeats * 60.0 / bpm / playbackRate * sampleRate)) : 0;
  }
};

void prepareCallbackThread(Session& session) {
  if (!session.asioCallback) return;
  // RtAudio 6's ASIO backend ignores RTAUDIO_SCHEDULE_REALTIME. Register
  // the actual driver callback thread, not the control thread opening it.
  // Keep the registration for this thread's lifetime, never once per block.
  thread_local bb::AudioThreadPriority scheduling;
  session.callbackRealtimePriority.store(scheduling.active(), std::memory_order_relaxed);
}

int audioCallback(void* outputBuffer, void* inputBuffer, unsigned nFrames, double, RtAudioStreamStatus status, void* userData) {
  auto& s = *static_cast<Session*>(userData);
  prepareCallbackThread(s);
  bb::DenormalScope denormals;
  auto* output = static_cast<float*>(outputBuffer);
  auto* input = static_cast<float*>(inputBuffer);
  bb::OutputCallbackScope safety{s.diagnostics, output, nFrames, s.outputChannels, s.sampleRate};
  const auto continuousPosition = s.outputClockFrames.fetch_add(nFrames, std::memory_order_relaxed);
  if (status & RTAUDIO_INPUT_OVERFLOW) s.diagnostics.inputOverflows.fetch_add(1);
  if (status & RTAUDIO_OUTPUT_UNDERFLOW) s.diagnostics.outputUnderflows.fetch_add(1);
  if (s.inputClock && nFrames * s.inputChannels <= s.synchronizedInput.size()) {
    s.inputClock->pull(s.synchronizedInput.data(), nFrames);
    input = s.synchronizedInput.data();
  }
  if (output) std::fill(output, output + static_cast<std::size_t>(nFrames) * s.outputChannels, 0.0f);
  if (status) s.xruns.fetch_add(1, std::memory_order_relaxed);
  if (!s.fadingEffects && !s.retiredEffects.load()&&s.pendingEffects.load()){s.graphSwapping.store(true);if(auto* next=s.pendingEffects.exchange(nullptr)){s.fadingEffects=s.effects;s.fadeRemaining=s.sampleRate/50;s.effects=next;s.publishedEffects.store(next);}s.graphSwapping.store(false);}
  s.quickReaders.fetch_add(1);
  if(!s.splitDevices)if(auto* writer=s.quickWriter.load())if(input){if(!writer->write(input,nFrames*s.inputChannels))s.writeOverflow.store(true);s.quickFrames.fetch_add(nFrames);}
  const float* effectInput=input;unsigned effectChannels=s.inputChannels;
  if(auto* loop=s.quickLoop.load())if(nFrames*2<=s.loopScratch.size()&&!loop->samples.empty()){auto cursor=s.loopCursor.load();auto count=loop->samples.size()/loop->channels;for(unsigned i=0;i<nFrames;++i)for(unsigned c=0;c<2;++c)s.loopScratch[i*2+c]=loop->samples[((cursor+i)%count)*loop->channels+std::min(c,loop->channels-1)]*std::min(1.f,float(std::min((cursor+i)%count,count-1-(cursor+i)%count))/64.f);s.loopCursor.store((cursor+nFrames)%count);effectInput=s.loopScratch.data();effectChannels=2;}
  s.quickReaders.fetch_sub(1);
  const int mode = s.monitorMode.load();
  const auto dspStart=std::chrono::steady_clock::now();
  if(s.tunerEnabled.load()&&input){const unsigned stride=std::max(1u,s.sampleRate/12000);for(unsigned i=0;i<nFrames;++i){s.tunerLow+=(input[i*s.inputChannels]-s.tunerLow)*float(1-std::exp(-2*3.141592653589793*1600/s.sampleRate));if(++s.tunerDecimate>=stride){s.tunerDecimate=0;s.tunerRing.push(&s.tunerLow,1);}}}
  if (effectInput && output && mode && nFrames * 2 <= s.effectsScratch.size()) {
    s.pluginReaders.fetch_add(1);
    auto* plugin = s.activePlugin.load();
    if (mode == 2 && plugin) {
      auto position = s.transportFrames.load() + std::uint64_t(s.startPositionMs / 1000 / s.playbackRate * s.sampleRate);
      double tempo = s.bpm * s.playbackRate, beatOffset = s.beatOffsetMs / 1000 / s.playbackRate;
      bool playing = !s.testing && !s.paused.load() && s.recording.load();
      s.timelineReaders.fetch_add(1);
      if (const auto* timeline = s.activeTimeline.load()) { position = timeline->positionFrames(); tempo = timeline->tempo(); beatOffset = timeline->beatOffsetSeconds(); playing = timeline->playing(); }
      s.timelineReaders.fetch_sub(1);
      plugin->process(effectInput, s.effectsScratch.data(), nFrames, effectChannels,
        position, s.sampleRate, tempo, playing, continuousPosition, beatOffset);
    }
    else if (mode == 2 && s.effects) s.effects->process(effectInput, s.effectsScratch.data(), nFrames, effectChannels);
    else for(unsigned i=0;i<nFrames;++i) for(unsigned c=0;c<2;++c) s.effectsScratch[i*2+c]=effectInput[i*effectChannels+std::min(c,effectChannels-1)];
    s.pluginReaders.fetch_sub(1);
    if(s.fadingEffects){if(mode==2&&!plugin)s.fadingEffects->process(effectInput,s.fadeScratch.data(),nFrames,effectChannels);for(unsigned i=0;i<nFrames;++i){float blend=1.f-float(s.fadeRemaining)/std::max(1u,s.sampleRate/50);for(unsigned c=0;c<2;++c)if(mode==2&&!plugin)s.effectsScratch[i*2+c]=s.effectsScratch[i*2+c]*blend+s.fadeScratch[i*2+c]*(1-blend);if(s.fadeRemaining)--s.fadeRemaining;}if(!s.fadeRemaining){s.retiredEffects.store(s.fadingEffects);s.fadingEffects=nullptr;}}
    const auto targetGain = s.monitorGain.load();
    for(unsigned i=0;i<nFrames;++i) {
      s.currentMonitorGain += std::clamp(targetGain - s.currentMonitorGain, -1.f / (s.sampleRate * .01f), 1.f / (s.sampleRate * .01f));
      for (unsigned c=0;c<2;++c) { const auto at=i*2+c; output[at]=s.tunerEnabled.load()?0:s.effectsScratch[at]*s.currentMonitorGain; storeMaximum(s.outputPeak,std::abs(output[at])); }
    }
  }
  s.dspLoad.store(float(std::chrono::duration<double>(std::chrono::steady_clock::now()-dspStart).count()*s.sampleRate/std::max(1u,nFrames)));
  if(s.testing&&output&&nFrames*2<=s.pcmScratch.size())for(auto& bus:s.pcmBuses){if(bus.clear.exchange(false)||!bus.enabled.load()){bus.ring.pop(s.pcmScratch.data(),s.pcmScratch.size());bus.started=false;continue;}if(!bus.started){if(bus.ring.available()<4096)continue;bus.started=true;}const auto count=bus.ring.pop(s.pcmScratch.data(),nFrames*2);if(count<nFrames*2){bus.started=false;s.pcmUnderruns.fetch_add(1);}for(size_t i=0;i<count;++i){output[i]+=s.pcmScratch[i];storeMaximum(s.outputPeak,std::abs(output[i]));}}
  if (s.testing) {
    s.timelineReaders.fetch_add(1);
    if (auto* timeline = s.activeTimeline.load()) timeline->mix(output, nFrames);
    s.timelineReaders.fetch_sub(1);
    if (input) {
      for (unsigned ch = 0; ch < std::min(2u, s.inputChannels); ++ch) {
        double squares = 0; float peak = 0;
        for (unsigned i = 0; i < nFrames; ++i) { const float v = input[i * s.inputChannels + ch]; peak = std::max(peak, std::abs(v)); squares += v * v; }
        storeMaximum(s.peak[ch], peak); s.rms[ch].store(static_cast<float>(std::sqrt(squares / std::max(1u, nFrames))));
        if (peak >= 0.999f) s.clipped.store(true);
      }
    }
    s.callbackFrames.fetch_add(nFrames, std::memory_order_relaxed);
    s.transportFrames.fetch_add(nFrames, std::memory_order_relaxed);
    return 0;
  }

  // Meter the input throughout count-in and recording. Capture remains gated
  // below, so the count-in never becomes part of the raw take.
  if (input) {
    for (unsigned ch = 0; ch < std::min(2u, s.inputChannels); ++ch) {
      double squares = 0; float peak = 0;
      for (unsigned i = 0; i < nFrames; ++i) {
        const float value = input[i * s.inputChannels + ch];
        peak = std::max(peak, std::abs(value)); squares += value * value;
      }
      storeMaximum(s.peak[ch], peak);
      s.rms[ch].store(static_cast<float>(std::sqrt(squares / std::max(1u, nFrames))));
      if (peak >= 0.999f) s.clipped.store(true);
    }
  }
  if (s.paused.load()) return 0;

  const auto initial = s.callbackFrames.fetch_add(nFrames, std::memory_order_relaxed);
  const auto countIn = s.countInFrames();
  const auto transportStartInBuffer = initial < countIn ? std::min<std::uint64_t>(nFrames, countIn - initial) : 0;
  const auto backingFrameCount = s.backingStream
    ? s.backingStream->totalFrames()
    : s.backing.channels ? s.backing.samples.size() / s.backing.channels : 0;
  const auto backingChannels = s.backingStream ? s.backingStream->channels() : s.backing.channels;
  std::size_t streamedSamples = 0;
  if (s.backingStream && transportStartInBuffer < nFrames) {
    const auto transportFrame = initial >= countIn ? initial - countIn : 0;
    const auto requestedFrames = static_cast<std::size_t>(std::min<std::uint64_t>(
      nFrames - transportStartInBuffer,
      transportFrame < backingFrameCount ? backingFrameCount - transportFrame : 0
    ));
    const auto requestedSamples = requestedFrames * backingChannels;
    if (requestedSamples > s.backingScratch.size()) {
      s.backingUnderflow.store(true);
      return 2;
    }
    streamedSamples = s.backingStream->read(s.backingScratch.data(), requestedSamples);
    if (streamedSamples != requestedSamples) {
      s.backingUnderflow.store(true);
      return 2;
    }
  }

  for (unsigned i = 0; i < nFrames; ++i) {
    const auto absolute = initial + i;
    if (output && input && s.monitor && !mode) {
      for (unsigned ch = 0; ch < 2; ++ch) output[i * 2 + ch] += input[i * s.inputChannels + std::min(ch, s.inputChannels - 1)] * s.monitorGain;
    }
    if (absolute < countIn) {
      if (output && s.countInBeats > 0) {
        const auto beatFrames = static_cast<std::uint64_t>(std::llround(60.0 / s.bpm / s.playbackRate * s.sampleRate));
        const auto beatPhase = beatFrames ? absolute % beatFrames : 0;
        if (beatPhase < s.sampleRate / 80) {
          const auto beat = beatFrames ? absolute / beatFrames : 0;
          const float click = static_cast<float>(std::sin(2 * kPi * (beat % 4 == 0 ? 1560.0 : 1080.0) * beatPhase / s.sampleRate) * (1.0 - beatPhase / static_cast<double>(s.sampleRate / 80)) * 0.22);
          output[i * 2] += click; output[i * 2 + 1] += click;
        }
      }
      continue;
    }
    const auto transportFrame = absolute - countIn;
    if (output && transportFrame < backingFrameCount) {
      if (s.backingStream) {
        const auto streamFrame = static_cast<std::size_t>(i - transportStartInBuffer);
        if ((streamFrame + 1) * backingChannels <= streamedSamples) {
          for (unsigned ch = 0; ch < 2; ++ch) {
            output[i * 2 + ch] += s.backingScratch[
              streamFrame * backingChannels + std::min(ch, backingChannels - 1)
            ];
          }
        }
      } else {
        for (unsigned ch = 0; ch < 2; ++ch) {
          output[i * 2 + ch] += s.backing.samples[
            transportFrame * s.backing.channels + std::min(ch, s.backing.channels - 1)
          ];
        }
      }
    }
    if (output && s.metronome) {
      const double sourceMs = s.startPositionMs + transportFrame * 1000.0 / s.sampleRate * s.playbackRate;
      const double beatMs = 60000.0 / s.bpm;
      double phase = std::fmod(sourceMs - s.beatOffsetMs, beatMs); if (phase < 0) phase += beatMs;
      const auto clickFrames = s.sampleRate / 80;
      const auto phaseFrames = static_cast<unsigned>(phase / 1000.0 / s.playbackRate * s.sampleRate);
      if (phaseFrames < clickFrames) {
        const auto beat = static_cast<long long>(std::floor((sourceMs - s.beatOffsetMs) / beatMs));
        const float click = static_cast<float>(std::sin(2 * kPi * (beat % 4 == 0 ? 1560.0 : 1080.0) * phaseFrames / s.sampleRate) * (1.0 - phaseFrames / static_cast<double>(clickFrames)) * 0.18);
        output[i * 2] += click; output[i * 2 + 1] += click;
      }
    }
  }

  if (initial + nFrames > countIn) {
    const auto activeFrames = nFrames - static_cast<unsigned>(transportStartInBuffer);
    auto unsetTimestamp = std::int64_t{0};
    const auto transportStartNs = steadyNowNs() + static_cast<std::int64_t>(
      transportStartInBuffer * 1'000'000'000ull / std::max(1u, s.sampleRate));
    s.outputTransportStartNs.compare_exchange_strong(unsetTimestamp, transportStartNs);
    s.transportFrames.fetch_add(activeFrames);
    s.recording.store(true);
  }

  if (input && !s.splitDevices && initial + nFrames > countIn) {
    const unsigned skip = static_cast<unsigned>(transportStartInBuffer);
    auto unsetTimestamp = std::int64_t{0};
    const auto captureStartNs = steadyNowNs() + static_cast<std::int64_t>(
      skip * 1'000'000'000ull / std::max(1u, s.sampleRate));
    s.inputCaptureStartNs.compare_exchange_strong(unsetTimestamp, captureStartNs);
    const auto* capture = input + static_cast<std::size_t>(skip) * s.inputChannels;
    const unsigned captureFrames = nFrames - skip;
    if (s.writer && !s.writer->write(capture, static_cast<std::size_t>(captureFrames) * s.inputChannels)) {
      s.xruns.fetch_add(1);
      s.writeOverflow.store(true);
    }
    s.inputFrames.fetch_add(captureFrames);
  }

  const auto backingFrames = backingFrameCount;
  const auto postRoll = static_cast<std::uint64_t>(s.sampleRate / 4);
  if (s.writeOverflow.load()) return 2;
  if (initial + nFrames >= countIn + backingFrames + postRoll) {
    s.outputTransportEndNs.store(steadyNowNs());
    s.finished.store(true);
    return 1;
  }
  return 0;
}

int splitInputCallback(void*, void* inputBuffer, unsigned nFrames, double, RtAudioStreamStatus status, void* userData) {
  auto& s = *static_cast<Session*>(userData);
  prepareCallbackThread(s);
  bb::DenormalScope denormals;
  auto* input = static_cast<float*>(inputBuffer);
  if (status & RTAUDIO_INPUT_OVERFLOW) s.diagnostics.inputOverflows.fetch_add(1);
  if (s.inputClock) s.inputClock->push(input, nFrames, s.inputAdcSeconds.load());
  s.quickReaders.fetch_add(1);
  if (auto* writer = s.quickWriter.load()) if (input) {
    if (!writer->write(input, nFrames * s.inputChannels)) s.writeOverflow.store(true);
    s.quickFrames.fetch_add(nFrames);
  }
  s.quickReaders.fetch_sub(1);
  if (status) s.xruns.fetch_add(1, std::memory_order_relaxed);
  if (s.finished.load()) return 1;
  if (!input || (!s.testing && !s.recording.load())) return 0;
  if (!s.testing && !s.paused.load()) {
    auto unset = std::numeric_limits<std::uint64_t>::max();
    s.inputStartTransportFrames.compare_exchange_strong(unset, s.transportFrames.load());
    auto unsetTimestamp = std::int64_t{0};
    s.inputCaptureStartNs.compare_exchange_strong(unsetTimestamp, steadyNowNs());
    if (s.writer && !s.writer->write(input, static_cast<std::size_t>(nFrames) * s.inputChannels)) {
      s.xruns.fetch_add(1);
      s.writeOverflow.store(true);
    }
    s.inputFrames.fetch_add(nFrames);
  }
  for (unsigned ch = 0; ch < std::min(2u, s.inputChannels); ++ch) {
    double squares = 0; float peak = 0;
    for (unsigned frame = 0; frame < nFrames; ++frame) {
      const float value = input[static_cast<std::size_t>(frame) * s.inputChannels + ch];
      peak = std::max(peak, std::abs(value)); squares += value * value;
    }
    storeMaximum(s.peak[ch], peak);
    s.rms[ch].store(static_cast<float>(std::sqrt(squares / std::max(1u, nFrames))));
    if (peak >= 0.999f) s.clipped.store(true);
  }
  return s.writeOverflow.load() ? 2 : 0;
}

#ifdef BANDBUDDY_PORTAUDIO_WASAPI
RtAudioStreamStatus portAudioStatus(PaStreamCallbackFlags flags) {
  RtAudioStreamStatus status = 0;
  if (flags & (paInputUnderflow | paInputOverflow)) status |= RTAUDIO_INPUT_OVERFLOW;
  if (flags & (paOutputUnderflow | paOutputOverflow)) status |= RTAUDIO_OUTPUT_UNDERFLOW;
  return status;
}

const float* selectPortAudioInput(Session& session, const void* input, unsigned long frames) {
  if (!input) return nullptr;
  const auto* samples = static_cast<const float*>(input);
  if (session.inputFirstChannel == 0 && session.deviceInputChannels == session.inputChannels) return samples;
  const auto required = static_cast<std::size_t>(frames) * session.inputChannels;
  if (required > session.mappedInput.size()) {
    session.writeOverflow.store(true);
    return nullptr;
  }
  for (unsigned long frame = 0; frame < frames; ++frame) {
    for (unsigned channel = 0; channel < session.inputChannels; ++channel) {
      session.mappedInput[static_cast<std::size_t>(frame) * session.inputChannels + channel] =
        samples[static_cast<std::size_t>(frame) * session.deviceInputChannels + session.inputFirstChannel + channel];
    }
  }
  return session.mappedInput.data();
}

int toPortAudioResult(int result) {
  return result == 0 ? paContinue : result == 1 ? paComplete : paAbort;
}

int portAudioOutputCallback(const void*, void* output, unsigned long frames, const PaStreamCallbackTimeInfo* time, PaStreamCallbackFlags flags, void* userData) {
  if (frames > std::numeric_limits<unsigned>::max()) return paAbort;
  if (time) static_cast<Session*>(userData)->outputDacSeconds.store(time->outputBufferDacTime);
  return toPortAudioResult(audioCallback(output, nullptr, static_cast<unsigned>(frames), 0, portAudioStatus(flags), userData));
}

int portAudioInputCallback(const void* input, void*, unsigned long frames, const PaStreamCallbackTimeInfo* time, PaStreamCallbackFlags flags, void* userData) {
  if (frames > std::numeric_limits<unsigned>::max()) return paAbort;
  auto& session = *static_cast<Session*>(userData);
  if (time) { session.inputAdcSeconds.store(time->inputBufferAdcTime); }
  const auto* selected = selectPortAudioInput(session, input, frames);
  if (session.writeOverflow.load()) return paAbort;
  return toPortAudioResult(splitInputCallback(nullptr, const_cast<float*>(selected), static_cast<unsigned>(frames), 0, portAudioStatus(flags), userData));
}

int portAudioDuplexCallback(const void* input, void* output, unsigned long frames, const PaStreamCallbackTimeInfo* time, PaStreamCallbackFlags flags, void* userData) {
  if (frames > std::numeric_limits<unsigned>::max()) return paAbort;
  auto& session = *static_cast<Session*>(userData);
  if (time) { session.inputAdcSeconds.store(time->inputBufferAdcTime); session.outputDacSeconds.store(time->outputBufferDacTime); }
  const auto* selected = selectPortAudioInput(session, input, frames);
  if (session.writeOverflow.load()) return paAbort;
  return toPortAudioResult(audioCallback(output, const_cast<float*>(selected), static_cast<unsigned>(frames), 0, portAudioStatus(flags), userData));
}

void portAudioStateCallback(PaStream*, unsigned int stateFlags, unsigned int, void* userData) {
  if (stateFlags & paWasapiStreamStateError) {
    static_cast<Session*>(userData)->errorType.store(RTAUDIO_DEVICE_DISCONNECT);
  }
}

PaWasapiStreamInfo wasapiStreamInfo(bool exclusive) {
  PaWasapiStreamInfo info{};
  info.size = sizeof(info);
  info.hostApiType = paWASAPI;
  info.version = 1;
  info.flags = (exclusive ? paWinWasapiExclusive : paWinWasapiAutoConvert) | paWinWasapiThreadPriority;
  info.threadPriority = exclusive ? eThreadPriorityProAudio : eThreadPriorityAudio;
  info.streamCategory = eAudioCategoryMedia;
  info.streamOption = eStreamOptionNone;
  return info;
}

std::string endpointIdUtf8(const wchar_t* id) {
  if (!id || !*id) return {};
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, id, -1, nullptr, 0, nullptr, nullptr);
  if (size <= 1) return {};
  std::string result(size, '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, id, -1, result.data(), size, nullptr, nullptr) != size) return {};
  result.pop_back();
  return result;
}

std::string wasapiEndpointId(PaDeviceIndex index) {
  // PortAudio lends its IMMDevice without AddRef. Only the GetId string is ours.
  void* device = nullptr;
  if (PaWasapi_GetIMMDevice(index, &device) != paNoError || !device) return {};
  LPWSTR rawId = nullptr;
  if (FAILED(static_cast<IMMDevice*>(device)->GetId(&rawId))) return {};
  const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> id(rawId, &CoTaskMemFree);
  return endpointIdUtf8(id.get());
}

std::string portAudioError(const char* operation, PaError error) {
  std::string message = std::string(operation) + ":code=" + std::to_string(error) + ":" + (Pa_GetErrorText(error) ? Pa_GetErrorText(error) : "unknown");
  if (error == paUnanticipatedHostError) {
    const auto* host = Pa_GetLastHostErrorInfo();
    if (host) message += ":hostApi=" + std::to_string(host->hostApiType) + ":hostCode=" + std::to_string(host->errorCode) + ":" + (host->errorText ? host->errorText : "unknown");
  }
  return message;
}
#endif

class Host {
 public:
  explicit Host(bool simulate = false) : simulate_(simulate) {
    eventThread_ = std::thread([this] { eventLoop(); });
  }
  ~Host() {
    shuttingDown_.store(true);
    stopSession(false);
    if (eventThread_.joinable()) eventThread_.join();
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    if (portAudioInitialized_) Pa_Terminate();
#endif
  }

  json devices(const std::string& backendFilter = "") {
    std::lock_guard lifecycleLock(lifecycleMutex_);
    json devices = json::array();
    if (simulate_) {
#ifdef _WIN32
      const std::string backend = "wasapi-shared";
#else
      const std::string backend = "coreaudio";
#endif
      devices.push_back({
        {"id", backend + ":0"}, {"backend", backend}, {"name", "BandBuddy simulated duplex device"},
        {"inputChannels", 2}, {"outputChannels", 2}, {"duplexChannels", 2},
        {"sampleRates", {44100, 48000, 96000}}, {"preferredSampleRate", 48000},
        {"defaultInput", true}, {"defaultOutput", true}
      });
      devices.push_back({
        {"id", backend + ":1"}, {"backend", backend}, {"name", "BandBuddy simulated secondary input"},
        {"inputChannels", 2}, {"outputChannels", 0}, {"duplexChannels", 0},
        {"sampleRates", {44100, 48000, 96000}}, {"preferredSampleRate", 48000},
        {"defaultInput", false}, {"defaultOutput", false}
      });
      return devices;
    }
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    if (backendFilter.empty() || backendFilter == "wasapi") {
      // Inventories run in fresh probe processes. Rebuilding the list directly
      // after Pa_Initialize needlessly unloads/reopens every endpoint driver.
      ensurePortAudio();
      const auto hostApi = Pa_HostApiTypeIdToHostApiIndex(paWASAPI);
      const auto* hostInfo = hostApi >= 0 ? Pa_GetHostApiInfo(hostApi) : nullptr;
      const auto count = Pa_GetDeviceCount();
      if (count < 0) throw std::runtime_error(portAudioError("AUDIO_DEVICE_ENUMERATION_FAILED", count));
      constexpr std::array<unsigned, 14> standardRates{
        4000, 5512, 8000, 9600, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 176400, 192000
      };
      for (PaDeviceIndex index = 0; index < count; ++index) {
        const auto* info = Pa_GetDeviceInfo(index);
        if (!info || info->hostApi != hostApi || (info->maxInputChannels <= 0 && info->maxOutputChannels <= 0)) continue;
        const auto endpointId = wasapiEndpointId(index);
        for (const bool exclusive : {false, true}) {
          auto streamInfo = wasapiStreamInfo(exclusive);
          PaStreamParameters input{};
          input.device = index;
          input.channelCount = std::min(2, info->maxInputChannels);
          input.sampleFormat = paFloat32;
          input.suggestedLatency = info->defaultLowInputLatency;
          input.hostApiSpecificStreamInfo = &streamInfo;
          PaStreamParameters output{};
          output.device = index;
          output.channelCount = std::min(2, info->maxOutputChannels);
          output.sampleFormat = paFloat32;
          output.suggestedLatency = info->defaultLowOutputLatency;
          output.hostApiSpecificStreamInfo = &streamInfo;
          std::vector<unsigned> rates;
          for (const auto rate : standardRates) {
            const auto supported = Pa_IsFormatSupported(
              info->maxInputChannels > 0 ? &input : nullptr,
              info->maxOutputChannels > 0 ? &output : nullptr,
              rate);
            if (supported == paFormatIsSupported) rates.push_back(rate);
          }
          if (rates.empty()) continue;
          const auto backend = exclusive ? "wasapi-exclusive" : "wasapi-shared";
          devices.push_back({
            {"id", deviceId(backend, static_cast<unsigned>(index), info->name ? info->name : "WASAPI device")},
            {"backend", backend}, {"name", info->name ? info->name : "WASAPI device"},
            {"inputChannels", info->maxInputChannels}, {"outputChannels", info->maxOutputChannels},
            {"duplexChannels", std::min(info->maxInputChannels, info->maxOutputChannels)}, {"sampleRates", rates},
            {"preferredSampleRate", static_cast<unsigned>(std::llround(info->defaultSampleRate))},
            {"defaultInput", hostInfo && hostInfo->defaultInputDevice == index},
            {"defaultOutput", hostInfo && hostInfo->defaultOutputDevice == index}
          });
          if (!endpointId.empty()) devices.back()["endpointId"] = endpointId;
        }
      }
    }
#endif
    std::vector<RtAudio::Api> apis;
    RtAudio::getCompiledApi(apis);
    for (auto api : apis) {
      if (api != RtAudio::WINDOWS_ASIO && api != RtAudio::WINDOWS_WASAPI && api != RtAudio::MACOSX_CORE) continue;
      if (!backendFilter.empty() && ((api == RtAudio::WINDOWS_ASIO && backendFilter != "asio")
        || (api == RtAudio::WINDOWS_WASAPI && backendFilter != "wasapi")
        || (api == RtAudio::MACOSX_CORE && backendFilter != "coreaudio"))) continue;
      try {
        // A registered ASIO driver can remain installed while its hardware is
        // unplugged. RtAudio reports that normal probe miss as a warning on
        // stderr; use a callback so the driver is simply omitted from this
        // fresh snapshot instead of presenting it as an application failure.
        RtAudio audio(api, [](RtAudioErrorType code, const std::string& message) {
          std::cerr << json({{"stage", "device-enumeration"}, {"driverErrorCode", code}, {"message", message}}).dump(-1, ' ', false, json::error_handler_t::replace) << '\n';
        });
        for (const auto id : audio.getDeviceIds()) {
          const auto info = audio.getDeviceInfo(id);
          const std::array<bool, 2> variants = api == RtAudio::WINDOWS_WASAPI ? std::array<bool, 2>{false, true} : std::array<bool, 2>{false, false};
          for (std::size_t variant = 0; variant < (api == RtAudio::WINDOWS_WASAPI ? 2u : 1u); ++variant) {
            const auto backend = backendName(api, variants[variant]);
            devices.push_back({
              {"id", deviceId(backend, id, info.name)}, {"backend", backend}, {"name", info.name},
              {"inputChannels", info.inputChannels}, {"outputChannels", info.outputChannels}, {"duplexChannels", info.duplexChannels},
              {"sampleRates", info.sampleRates}, {"preferredSampleRate", info.preferredSampleRate ? info.preferredSampleRate : info.currentSampleRate},
              {"currentSampleRate", info.currentSampleRate},
              {"defaultInput", info.isDefaultInput}, {"defaultOutput", info.isDefaultOutput}
            });
          }
        }
      } catch (const std::exception& error) { throw std::runtime_error(std::string("AUDIO_DEVICE_ENUMERATION_FAILED:") + error.what()); }
    }
    return devices;
  }

  json start(const json& params, bool testing) {
    std::lock_guard lifecycleLock(lifecycleMutex_);
    stopSession(false);
    auto session = std::make_unique<Session>();
    const bool outputOnly = params.value("outputOnly", false);
    const auto backend = params.value("backend", "auto");
    session->asioCallback = backend == "asio";
    const auto api = backendApi(backend);
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    const bool usePortAudio = !simulate_ && (backend == "wasapi-shared" || backend == "wasapi-exclusive");
    if (usePortAudio) ensurePortAudio();
    session->portAudio = usePortAudio;
#else
    const bool usePortAudio = false;
#endif
    if (!simulate_ && !usePortAudio) {
      Session* target = session.get();
      session->audio = std::make_unique<RtAudio>(api, [target](RtAudioErrorType type, const std::string&) {
        if (type != RTAUDIO_NO_ERROR && type != RTAUDIO_WARNING) target->errorType.store(static_cast<int>(type));
      });
    }
    const auto parsedInputId = parseDeviceId(params.value("inputDeviceId", ""));
    const auto parsedOutputId = parseDeviceId(params.value("outputDeviceId", ""));
    unsigned inputId = 0;
    unsigned outputId = 0;
    if (simulate_) {
      inputId = parsedInputId.value_or(0u);
      outputId = parsedOutputId.value_or(0u);
    } else if (usePortAudio) {
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
      const auto hostApi = Pa_HostApiTypeIdToHostApiIndex(paWASAPI);
      const auto* hostInfo = hostApi >= 0 ? Pa_GetHostApiInfo(hostApi) : nullptr;
      if (!hostInfo) throw std::runtime_error("WASAPI_HOST_API_MISSING");
      if (!outputOnly && !parsedInputId && hostInfo->defaultInputDevice == paNoDevice) throw std::runtime_error("NO_AUDIO_INPUT_DEVICE");
      if (!parsedOutputId && hostInfo->defaultOutputDevice == paNoDevice) throw std::runtime_error("NO_AUDIO_OUTPUT_DEVICE");
      inputId = parsedInputId.value_or(static_cast<unsigned>(hostInfo->defaultInputDevice));
      outputId = parsedOutputId.value_or(static_cast<unsigned>(hostInfo->defaultOutputDevice));
#endif
    } else {
      inputId = parsedInputId.value_or(session->audio->getDefaultInputDevice());
      outputId = parsedOutputId.value_or(session->audio->getDefaultOutputDevice());
    }
    const auto inputChannels = outputOnly ? std::vector<unsigned>{} : params.value("inputChannels", std::vector<unsigned>{0});
    if ((!outputOnly && inputChannels.empty()) || inputChannels.size() > 2) throw std::runtime_error("INPUT_CHANNELS_INVALID");
    session->inputChannels = static_cast<unsigned>(inputChannels.size());
    session->splitDevices = !outputOnly && (usePortAudio || inputId != outputId);
    if (!simulate_ && !usePortAudio && session->splitDevices) {
      Session* target = session.get();
      session->inputAudio = std::make_unique<RtAudio>(api, [target](RtAudioErrorType type, const std::string&) {
        if (type != RTAUDIO_NO_ERROR && type != RTAUDIO_WARNING) target->errorType.store(static_cast<int>(type));
      });
    }
    session->testing = testing;
    session->sampleRate = params.value("sampleRate", 0u);
    if (!session->sampleRate) {
      if (simulate_) session->sampleRate = 48000;
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
      else if (usePortAudio) {
        const auto* outputInfo = Pa_GetDeviceInfo(static_cast<PaDeviceIndex>(outputId));
        if (!outputInfo) throw std::runtime_error("SELECTED_OUTPUT_DEVICE_MISSING");
        session->sampleRate = static_cast<unsigned>(std::llround(outputInfo->defaultSampleRate));
      }
#endif
      else {
        const auto outputInfo = session->audio->getDeviceInfo(outputId);
        session->sampleRate = backend == "asio" && outputInfo.currentSampleRate
          ? outputInfo.currentSampleRate : outputInfo.preferredSampleRate ? outputInfo.preferredSampleRate : 48000;
      }
    }
    session->inputSampleRate = session->splitDevices ? params.value("inputSampleRate", session->sampleRate) : session->sampleRate;
    if (session->inputSampleRate < 8000 || session->inputSampleRate > 192000 || session->sampleRate < 8000 || session->sampleRate > 192000) throw std::runtime_error("AUDIO_SAMPLE_RATE_INVALID");
    session->bufferFrames = params.value("bufferFrames", 0u);
    if (simulate_ && !session->bufferFrames) session->bufferFrames = 256;
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    if (usePortAudio) {
      session->inputFirstChannel = outputOnly ? 0 : inputChannels.front();
      session->deviceInputChannels = session->inputFirstChannel + session->inputChannels;
      session->mappedInput.resize(static_cast<std::size_t>(std::max(16384u, session->bufferFrames)) * session->inputChannels);
    }
#endif
    session->monitor = params.value("softwareMonitoring", false);
    if (session->splitDevices) {
      session->inputClock = std::make_unique<bb::InputClockBridge>(session->inputSampleRate, session->sampleRate,
        session->inputChannels, session->bufferFrames ? session->bufferFrames : 256);
      session->synchronizedInput.resize(262144 * session->inputChannels);
    }
    session->effectsScratch.resize(262144 * 2);
    session->fadeScratch.resize(262144 * 2);session->loopScratch.resize(262144 * 2);
    session->monitorMode.store(params.value("monitorMode", 0));
    if (params.contains("effects")) session->effects = new bb::Effects(params["effects"], session->sampleRate);
    session->publishedEffects.store(session->effects);
    if (params.contains("pluginMapping")) {
      session->plugin = std::make_unique<bb::ipc::Client>(pathFromUtf8(params.at("pluginMapping")), session->bufferFrames ? session->bufferFrames : 2048);
      session->activePlugin.store(session->plugin.get());
    }
    session->monitorGain = params.value("monitorGain", std::pow(10.0f, params.value("monitorGainDb", -6.0f) / 20.0f));
    session->currentMonitorGain = session->monitorGain.load();
    session->playbackRate = params.value("playbackRate", 1.0);
    session->startPositionMs = params.value("startPositionMs", 0.0);
    session->endPositionMs = params.value("endPositionMs", session->startPositionMs);
    session->bpm = params.value("metronomeBpm", 120.0);
    session->beatOffsetMs = params.value("metronomeOffsetMs", 0.0);
    session->metronome = params.value("metronomeEnabled", false);
    session->countInBeats = params.value("countInBeats", 0u);
    session->simulateXrunEveryCallbacks = params.value("simulateXrunEveryCallbacks", 0u);
    session->simulateInputClockPpm = params.value("simulateInputClockPpm", 0.0);
    session->simulateTimeScale = std::clamp(params.value("simulateTimeScale", 1.0), 0.01, 10.0);
    if (!testing) {
      session->backingStream = std::make_unique<WaveStream>(pathFromUtf8(params.at("backingPath").get<std::string>()),
        params.contains("backingFrames") ? session->sampleRate : 0, params.value("backingFrames", std::uint64_t(0)));
      if (session->backingStream->sampleRate() != session->sampleRate) throw std::runtime_error("BACKING_SAMPLE_RATE_MISMATCH");
      session->backingScratch.resize(
        static_cast<std::size_t>(262144) * session->backingStream->channels()
      );
      session->writer = std::make_unique<WaveWriter>(pathFromUtf8(params.at("capturePath").get<std::string>()), session->inputSampleRate, session->inputChannels, true);
    }
    if (simulate_) {
      const auto result = json{{"inputSampleRate", session->inputSampleRate}, {"sampleRate", session->sampleRate}, {"bufferFrames", session->bufferFrames},
        {"latencyMs", session->bufferFrames * 2000.0 / session->sampleRate}, {"splitDevices", session->splitDevices},
        {"streamingBacking", !testing}, {"backingBufferFrames", testing ? 0 : session->backingStream->bufferFrames()}};
      Session* running = session.get();
      if (running->splitDevices) {
        running->simulator = std::thread([running] {
          std::vector<float> input(static_cast<std::size_t>(running->bufferFrames) * running->inputChannels);
          std::vector<float> output(static_cast<std::size_t>(running->bufferFrames) * 2);
          std::uint64_t generatedFrames = 0;
          std::uint64_t callback = 0;
          double pendingInputFrames = 0;
          const auto clockScale = double(running->inputSampleRate) / running->sampleRate * (1.0 + running->simulateInputClockPpm / 1'000'000.0);
          while (!running->stopRequested.load() && !running->finished.load()) {
            if (audioCallback(output.data(), nullptr, running->bufferFrames, 0, 0, running) != 0) break;
            pendingInputFrames += running->bufferFrames * clockScale;
            while (pendingInputFrames >= running->bufferFrames && !running->finished.load()) {
              for (unsigned frame = 0; frame < running->bufferFrames; ++frame) {
                for (unsigned channel = 0; channel < running->inputChannels; ++channel) {
                  const double frequency = channel == 0 ? 440.0 : 660.0;
                  const float amplitude = channel == 0 ? 0.25f : 0.125f;
                  input[static_cast<std::size_t>(frame) * running->inputChannels + channel] =
                    amplitude * static_cast<float>(std::sin(2 * kPi * frequency * (generatedFrames + frame) / running->inputSampleRate));
                }
              }
              generatedFrames += running->bufferFrames;
              pendingInputFrames -= running->bufferFrames;
              const auto status = running->simulateXrunEveryCallbacks && ++callback % running->simulateXrunEveryCallbacks == 0
                ? static_cast<RtAudioStreamStatus>(RTAUDIO_INPUT_OVERFLOW) : 0u;
              if (splitInputCallback(nullptr, input.data(), running->bufferFrames, 0, status, running) != 0) break;
            }
            const auto blockDuration = std::chrono::duration<double>(running->bufferFrames / static_cast<double>(running->sampleRate) * running->simulateTimeScale);
            if (blockDuration >= std::chrono::milliseconds(1)) { thread_local bb::WorkerWait wait; wait.wait(std::chrono::duration_cast<std::chrono::nanoseconds>(blockDuration)); }
            else std::this_thread::yield();
          }
        });
      } else {
        running->simulator = std::thread([running] {
          std::vector<float> input(static_cast<std::size_t>(running->bufferFrames) * running->inputChannels);
          std::vector<float> output(static_cast<std::size_t>(running->bufferFrames) * 2);
          std::uint64_t callback = 0;
          while (!running->stopRequested.load() && !running->finished.load()) {
            const auto initial = running->callbackFrames.load();
            for (unsigned frame = 0; frame < running->bufferFrames; ++frame) {
              for (unsigned channel = 0; channel < running->inputChannels; ++channel) {
                const double frequency = channel == 0 ? 440.0 : 660.0;
                const float amplitude = channel == 0 ? 0.25f : 0.125f;
                input[static_cast<std::size_t>(frame) * running->inputChannels + channel] =
                  amplitude * static_cast<float>(std::sin(2 * kPi * frequency * (initial + frame) / running->sampleRate));
              }
            }
            const auto status = running->simulateXrunEveryCallbacks && ++callback % running->simulateXrunEveryCallbacks == 0
              ? static_cast<RtAudioStreamStatus>(RTAUDIO_INPUT_OVERFLOW) : 0u;
            if (audioCallback(output.data(), input.data(), running->bufferFrames, 0, status, running) != 0) break;
            const auto blockDuration = std::chrono::duration<double>(running->bufferFrames / static_cast<double>(running->sampleRate) * running->simulateTimeScale);
            if (blockDuration >= std::chrono::milliseconds(1)) { thread_local bb::WorkerWait wait; wait.wait(std::chrono::duration_cast<std::chrono::nanoseconds>(blockDuration)); }
            else std::this_thread::yield();
          }
        });
      }
      // Publish only after the simulator thread object is fully constructed;
      // the event thread may otherwise race with stopSession().
      { std::lock_guard lock(sessionMutex_); session_ = std::move(session); }
      return result;
    }
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    if (usePortAudio) {
      const auto* inputDevice = Pa_GetDeviceInfo(static_cast<PaDeviceIndex>(inputId));
      const auto* outputDevice = Pa_GetDeviceInfo(static_cast<PaDeviceIndex>(outputId));
      const auto hostApi = Pa_HostApiTypeIdToHostApiIndex(paWASAPI);
      if (!outputOnly && (!inputDevice || inputDevice->hostApi != hostApi)) throw std::runtime_error("SELECTED_INPUT_DEVICE_MISSING");
      if (!outputDevice || outputDevice->hostApi != hostApi) throw std::runtime_error("SELECTED_OUTPUT_DEVICE_MISSING");
      if (!outputOnly && session->deviceInputChannels > static_cast<unsigned>(inputDevice->maxInputChannels)) throw std::runtime_error("INPUT_CHANNEL_UNAVAILABLE");
      if (outputDevice->maxOutputChannels < 2) throw std::runtime_error("OUTPUT_STEREO_UNAVAILABLE");

      const bool exclusive = backend == "wasapi-exclusive";
      auto inputWasapi = wasapiStreamInfo(exclusive);
      auto outputWasapi = wasapiStreamInfo(exclusive);
      const auto requestedFrames = session->bufferFrames;
      const auto requestedLatency = requestedFrames / static_cast<double>(session->sampleRate);
      PaStreamParameters input{};
      input.device = static_cast<PaDeviceIndex>(inputId);
      input.channelCount = static_cast<int>(session->deviceInputChannels);
      input.sampleFormat = paFloat32;
      input.suggestedLatency = outputOnly ? 0 : requestedFrames ? requestedLatency : inputDevice->defaultLowInputLatency;
      input.hostApiSpecificStreamInfo = &inputWasapi;
      PaStreamParameters output{};
      output.device = static_cast<PaDeviceIndex>(outputId);
      output.channelCount = 2;
      output.sampleFormat = paFloat32;
      output.suggestedLatency = requestedFrames ? requestedLatency : outputDevice->defaultLowOutputLatency;
      output.hostApiSpecificStreamInfo = &outputWasapi;
      const auto streamFlags = static_cast<PaStreamFlags>(paClipOff | paDitherOff);

      if (session->splitDevices) {
        auto error = Pa_OpenStream(&session->paInputAudio, &input, nullptr, session->inputSampleRate, requestedFrames,
          streamFlags, portAudioInputCallback, session.get());
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_INPUT_OPEN_FAILED", error));
        error = PaWasapi_SetStreamStateHandler(session->paInputAudio, portAudioStateCallback, session.get());
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_INPUT_STATE_HANDLER_FAILED", error));
        error = Pa_OpenStream(&session->paAudio, nullptr, &output, session->sampleRate, requestedFrames,
          streamFlags, portAudioOutputCallback, session.get());
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_OUTPUT_OPEN_FAILED", error));
        error = PaWasapi_SetStreamStateHandler(session->paAudio, portAudioStateCallback, session.get());
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_OUTPUT_STATE_HANDLER_FAILED", error));
        if (session->plugin) { unsigned frames = 0; PaWasapi_GetFramesPerHostBuffer(session->paAudio, nullptr, &frames); session->plugin->configureBuffer(frames ? frames : requestedFrames ? requestedFrames : 2048); }
        error = Pa_StartStream(session->paInputAudio);
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_INPUT_START_FAILED", error));
        error = Pa_StartStream(session->paAudio);
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_OUTPUT_START_FAILED", error));
      } else {
        auto error = Pa_OpenStream(&session->paAudio, outputOnly ? nullptr : &input, &output, session->sampleRate, requestedFrames,
          streamFlags, portAudioDuplexCallback, session.get());
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_OPEN_FAILED", error));
        error = PaWasapi_SetStreamStateHandler(session->paAudio, portAudioStateCallback, session.get());
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_STATE_HANDLER_FAILED", error));
        if (session->plugin) { unsigned frames = 0; PaWasapi_GetFramesPerHostBuffer(session->paAudio, nullptr, &frames); session->plugin->configureBuffer(frames ? frames : requestedFrames ? requestedFrames : 2048); }
        error = Pa_StartStream(session->paAudio);
        if (error != paNoError) throw std::runtime_error(portAudioError("AUDIO_START_FAILED", error));
      }

      const auto* outputStream = Pa_GetStreamInfo(session->paAudio);
      const auto* inputStream = session->splitDevices ? Pa_GetStreamInfo(session->paInputAudio) : outputStream;
      if (!outputStream || !inputStream) throw std::runtime_error("AUDIO_STREAM_INFO_MISSING");
      if (std::abs(outputStream->sampleRate - session->sampleRate) > 0.5) throw std::runtime_error("AUDIO_SAMPLE_RATE_CHANGED");
      unsigned actualInputFrames = 0;
      unsigned actualOutputFrames = 0;
      if (session->splitDevices) {
        PaWasapi_GetFramesPerHostBuffer(session->paInputAudio, &actualInputFrames, nullptr);
        PaWasapi_GetFramesPerHostBuffer(session->paAudio, nullptr, &actualOutputFrames);
      } else {
        PaWasapi_GetFramesPerHostBuffer(session->paAudio, &actualInputFrames, &actualOutputFrames);
      }
      session->bufferFrames = std::max(actualInputFrames, actualOutputFrames);
      if (!session->bufferFrames) session->bufferFrames = requestedFrames ? requestedFrames : 256;
      session->inputBufferFrames = session->bufferFrames;
      const auto latencyMs = (inputStream->inputLatency + outputStream->outputLatency) * 1000.0;
      const auto result = json{{"inputSampleRate", session->inputSampleRate}, {"sampleRate", session->sampleRate}, {"bufferFrames", session->bufferFrames},
        {"latencyMs", latencyMs}, {"splitDevices", session->splitDevices},
        {"streamingBacking", !testing}, {"backingBufferFrames", session->backingStream ? session->backingStream->bufferFrames() : 0}};
      { std::lock_guard lock(sessionMutex_); session_ = std::move(session); }
      return result;
    }
#endif
    RtAudio::StreamParameters input{inputId, session->inputChannels, outputOnly ? 0 : inputChannels.front()};
    RtAudio::StreamParameters output{outputId, 2, 0};
    RtAudio::StreamOptions options;
    options.flags = RTAUDIO_MINIMIZE_LATENCY | RTAUDIO_SCHEDULE_REALTIME;
    if (backend == "asio") options.flags |= RTAUDIO_HOG_DEVICE;
    long latency = 0;
    if (session->splitDevices) {
      auto inputBufferFrames = session->bufferFrames;
      const auto inputError = session->inputAudio->openStream(nullptr, &input, RTAUDIO_FLOAT32, session->inputSampleRate, &inputBufferFrames, splitInputCallback, session.get(), &options);
      if (inputError != RTAUDIO_NO_ERROR) throw std::runtime_error("AUDIO_INPUT_OPEN_FAILED:" + session->inputAudio->getErrorText());
      session->inputBufferFrames = inputBufferFrames;
      auto outputBufferFrames = session->bufferFrames;
      const auto outputError = session->audio->openStream(&output, nullptr, RTAUDIO_FLOAT32, session->sampleRate, &outputBufferFrames, audioCallback, session.get(), &options);
      if (outputError != RTAUDIO_NO_ERROR) throw std::runtime_error("AUDIO_OUTPUT_OPEN_FAILED:" + session->audio->getErrorText());
      session->bufferFrames = outputBufferFrames;
      if (session->plugin) session->plugin->configureBuffer(outputBufferFrames);
      latency = session->inputAudio->getStreamLatency() + session->audio->getStreamLatency();
      const auto inputStartError = session->inputAudio->startStream();
      if (inputStartError != RTAUDIO_NO_ERROR) throw std::runtime_error("AUDIO_INPUT_START_FAILED:" + session->inputAudio->getErrorText());
      const auto outputStartError = session->audio->startStream();
      if (outputStartError != RTAUDIO_NO_ERROR) throw std::runtime_error("AUDIO_OUTPUT_START_FAILED:" + session->audio->getErrorText());
    } else {
      auto bufferFrames = session->bufferFrames;
      const auto error = session->audio->openStream(&output, outputOnly ? nullptr : &input, RTAUDIO_FLOAT32, session->sampleRate, &bufferFrames, audioCallback, session.get(), &options);
      if (error != RTAUDIO_NO_ERROR) throw std::runtime_error("AUDIO_OPEN_FAILED:" + session->audio->getErrorText());
      session->bufferFrames = bufferFrames;
      session->inputBufferFrames = bufferFrames;
      if (session->plugin) session->plugin->configureBuffer(bufferFrames);
      latency = session->audio->getStreamLatency();
      const auto startError = session->audio->startStream();
      if (startError != RTAUDIO_NO_ERROR) throw std::runtime_error("AUDIO_START_FAILED:" + session->audio->getErrorText());
    }
    const auto actualRate = session->audio->getStreamSampleRate();
    if (actualRate && actualRate != session->sampleRate) throw std::runtime_error("AUDIO_SAMPLE_RATE_CHANGED");
    const auto result = json{{"inputSampleRate", session->inputSampleRate}, {"sampleRate", session->sampleRate}, {"bufferFrames", session->bufferFrames},
      {"latencyMs", latency > 0 ? latency * 1000.0 / session->sampleRate : 0.0}, {"splitDevices", session->splitDevices},
      {"streamingBacking", !testing}, {"backingBufferFrames", session->backingStream ? session->backingStream->bufferFrames() : 0}};
    { std::lock_guard lock(sessionMutex_); session_ = std::move(session); }
    return result;
  }

  json stopSession(bool emitFinished) {
    std::lock_guard lifecycleLock(lifecycleMutex_);
    std::unique_ptr<Session> session;
    { std::lock_guard lock(sessionMutex_); session = std::move(session_); }
    if (!session) return nullptr;
    session->stopRequested.store(true);
    if (!session->outputTransportEndNs.load()) session->outputTransportEndNs.store(steadyNowNs());
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    if (session->portAudio) {
      const auto stopPortAudio = [](PaStream* stream) {
        if (!stream) return;
        const auto active = Pa_IsStreamActive(stream);
        if (active > 0) {
          Pa_AbortStream(stream);
        } else if (active < 0) Pa_AbortStream(stream);
      };
      stopPortAudio(session->paInputAudio);
      stopPortAudio(session->paAudio);
    }
#endif
    // Stop the device clock immediately. Only the capture writer's already
    // accepted samples are drained; queued speaker buffers need not play out.
    try { if (session->inputAudio && session->inputAudio->isStreamRunning()) session->inputAudio->abortStream(); } catch (...) {}
    try { if (session->audio && session->audio->isStreamRunning()) session->audio->abortStream(); } catch (...) {}
    if (session->simulator.joinable()) session->simulator.join();
    if (session->writer) {
      session->writer->close();
      // Buffered I/O can fail on the final drain, even after successful
      // callbacks. Leave the capture and journal for recovery in that case.
      if (!session->writer->healthy()) {
        session.reset();
        if (emitFinished) emit({{"event", "error"}, {"data", {{"error", "CAPTURE_WRITE_FAILED"}, {"capture", nullptr}}}});
        return nullptr;
      }
    }
    const auto frames = session->writer ? session->writer->framesWritten() : 0;
    double clockCorrectionRatio = 1.0;
    auto correctionOutputFrames = session->transportFrames.load();
    const auto inputStartOutputFrames = session->inputStartTransportFrames.load() == std::numeric_limits<std::uint64_t>::max()
      ? 0 : session->inputStartTransportFrames.load();
    if (session->splitDevices && session->sampleRate && frames > session->inputSampleRate * 5ull) {
      const auto inputStart = session->inputStartTransportFrames.load();
      const auto outputEnd = session->transportFrames.load();
      if (inputStart != std::numeric_limits<std::uint64_t>::max() && outputEnd > inputStart) {
        const auto outputFrames = outputEnd - inputStart;
        correctionOutputFrames = outputFrames;
        clockCorrectionRatio = std::clamp((frames / double(session->inputSampleRate)) / (outputFrames / double(session->sampleRate)), 0.98, 1.02);
      }
    }
    const json result{{"pluginFaults", session->plugin ? session->plugin->faultSummary() : json(nullptr)}, {"diagnostics", session->diagnostics.snapshot()}, {"frames", frames}, {"sampleRate", session->inputSampleRate}, {"outputSampleRate", session->sampleRate}, {"channels", session->inputChannels}, {"xruns", session->xruns.load()},
      {"durationMs", session->sampleRate ? frames * 1000.0 / session->inputSampleRate : 0.0},
      {"outputFrames", session->transportFrames.load()}, {"correctionOutputFrames", correctionOutputFrames}, {"clockCorrectionRatio", clockCorrectionRatio},
      {"inputStartOutputFrames", inputStartOutputFrames}, {"outputTransportStartNs", session->outputTransportStartNs.load()},
      {"inputCaptureStartNs", session->inputCaptureStartNs.load()}, {"outputTransportEndNs", session->outputTransportEndNs.load()}};
    session.reset(); // Release shared mappings before notifying the supervisor.
    if (emitFinished) emit({{"event", "finished"}, {"data", result}});
    return result;
  }

  json updateEffects(const json& params) {
    std::lock_guard lock(sessionMutex_);
    if(!session_) throw std::runtime_error("NO_AUDIO_SESSION");
    auto& s=*session_;
    if (params.contains("monitorGain")) {
      const auto gain = params.at("monitorGain").get<float>();
      if (!std::isfinite(gain) || gain < 0 || gain > 16) throw std::runtime_error("MONITOR_GAIN_INVALID");
      s.monitorGain.store(gain);
    }
    if (params.contains("pluginMapping")) {
      std::unique_ptr<bb::ipc::Client> next;
      if (!params["pluginMapping"].is_null()) next = std::make_unique<bb::ipc::Client>(pathFromUtf8(params["pluginMapping"]), s.bufferFrames);
      s.activePlugin.store(nullptr);
      while (s.pluginReaders.load()) std::this_thread::sleep_for(std::chrono::milliseconds(1));
      s.plugin = std::move(next); s.activePlugin.store(s.plugin.get());
    }
    if(params.contains("mode")) {
      const int mode=params.at("mode");
      s.monitorMode.store(mode);
    }
    delete s.retiredEffects.exchange(nullptr);
    if(params.contains("prepared")) {
      auto next=std::make_unique<bb::Effects>(params["prepared"],s.sampleRate);
      delete s.pendingEffects.exchange(next.release());
    } else if(params.contains("chain")) {
      // The control thread owns replacement; update only the acknowledged instance.
      if(s.pendingEffects.load()||s.graphSwapping.load()) throw std::runtime_error("EFFECT_CHAIN_LOADING");
      if(auto* active=s.publishedEffects.load()) active->update(params["chain"]);
    }
    return true;
  }

  json quickCommand(const json& params) {
    std::lock_guard lock(sessionMutex_);
    if(!session_||!session_->testing)throw std::runtime_error("请先启动军火库监听");
    auto& s=*session_;const auto action=params.at("action").get<std::string>();
    auto drain=[&](){while(s.quickReaders.load())std::this_thread::sleep_for(std::chrono::milliseconds(1));};
    if(action=="record"){if(s.quickWriter.load())throw std::runtime_error("快录已开始");if(s.quickLoop.load())throw std::runtime_error("请先停止 DI 循环");s.quickFrames.store(0);s.writeOverflow.store(false);s.quickWriter.store(new WaveWriter(pathFromUtf8(params.at("path").get<std::string>()),s.inputSampleRate,s.inputChannels,true));}
    else if(action=="stopRecord"){auto* writer=s.quickWriter.exchange(nullptr);drain();bool healthy=true;if(writer){writer->close();healthy=writer->healthy();s.quickFrames.store(writer->framesWritten());delete writer;}if(!healthy||s.writeOverflow.load())throw std::runtime_error("快录写入中断，已保留干声文件");}
    else if(action=="loop"){if(s.quickWriter.load())throw std::runtime_error("请先停止快录");auto next=std::make_unique<WaveData>(readFloatWaveFile(pathFromUtf8(params.at("path").get<std::string>())));if(next->sampleRate!=s.sampleRate||next->samples.empty()||next->samples.size()/next->channels>s.sampleRate*60u)throw std::runtime_error("DI 循环需要相同采样率且不超过 60 秒");auto* old=s.quickLoop.exchange(nullptr);drain();delete old;s.loopCursor.store(0);s.quickLoop.store(next.release());}
    else if(action=="stopLoop"){auto* old=s.quickLoop.exchange(nullptr);drain();delete old;}
    else if(action=="tuner"){s.tunerEnabled.store(params.value("enabled",false));s.pitchHz.store(0);s.tunerCount=0;}
    else if(action!="state")throw std::runtime_error("未知快录操作");
    return {{"pluginFaults",s.plugin?s.plugin->faultSummary():json(nullptr)},{"recording",s.quickWriter.load()!=nullptr},{"looping",s.quickLoop.load()!=nullptr},{"frames",s.quickFrames.load()},{"sampleRate",s.inputSampleRate},{"channels",s.inputChannels},{"durationMs",s.quickFrames.load()*1000.0/s.inputSampleRate}};
  }

  json feedPcm(const json& params){
    std::lock_guard lock(sessionMutex_);if(!session_||!session_->testing)return false;
    auto& s=*session_;const unsigned id=params.at("bus");if(id>=s.pcmBuses.size())throw std::runtime_error("INVALID_PCM_BUS");auto& bus=s.pcmBuses[id];
    if(params.value("reset",false)){bus.enabled.store(false);bus.clear.store(true);bus.converter.reset();return true;}
    const double sourceRate=params.at("sampleRate");const auto input=params.at("samples").get<std::vector<float>>();if(sourceRate<8000||sourceRate>192000||input.size()>16384||input.size()%2)throw std::runtime_error("INVALID_PCM_PACKET");for(float x:input)if(!std::isfinite(x))throw std::runtime_error("INVALID_PCM_SAMPLE");
    const auto output=bus.converter.convert(input,sourceRate,s.sampleRate);if(!bus.ring.push(output.data(),output.size()))throw std::runtime_error("PCM_OUTPUT_OVERFLOW");bus.enabled.store(true);return true;
  }

  json timeline(const json& params) {
    std::lock_guard lock(sessionMutex_);
    if (!session_ || !session_->testing) throw std::runtime_error("TIMELINE_SESSION_UNAVAILABLE");
    auto& s = *session_; const auto action = params.at("action").get<std::string>();
    if (action == "load" || action == "unload") {
      std::unique_ptr<bb::Timeline> next;
      if (action == "load") next = std::make_unique<bb::Timeline>(params.at("graph"), s.sampleRate);
      s.activeTimeline.store(nullptr);
      while (s.timelineReaders.load()) std::this_thread::sleep_for(std::chrono::milliseconds(1));
      s.timeline = std::move(next); s.activeTimeline.store(s.timeline.get());
    } else {
      if (!s.timeline) throw std::runtime_error("TIMELINE_NOT_LOADED");
      if (action == "play") s.timeline->play(params.value("countInBeats", 0u));
      else if (action == "pause") s.timeline->pause();
      else if (action == "seek") s.timeline->seek(params.at("positionMs"));
      else if (action == "update") s.timeline->update(params.at("state"));
      else if (action == "attach") { s.timeline->attach(params.at("tracks"), params.value("replace", false)); s.timeline->update(params.at("state")); }
      else if (action != "state") throw std::runtime_error("TIMELINE_COMMAND_UNKNOWN");
    }
    return s.timeline ? s.timeline->state() : json(nullptr);
  }

  json pauseSession() {
    std::lock_guard lock(sessionMutex_);
    if (!session_ || session_->testing) return false;
    session_->paused.store(true);
    return true;
  }

  json resumeSession() {
    std::lock_guard lock(sessionMutex_);
    if (!session_ || session_->testing) return false;
    session_->paused.store(false);
    return true;
  }

 private:
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
  void ensurePortAudio() {
    if (portAudioInitialized_) return;
    std::cerr << "{\"stage\":\"wasapi-initialize\",\"backend\":\"wasapi\"}" << std::endl;
    const auto error = Pa_Initialize();
    if (error != paNoError) throw std::runtime_error(portAudioError("PORTAUDIO_INITIALIZE_FAILED", error));
    portAudioInitialized_ = true;
  }
#endif
  void eventLoop() {
    while (!shuttingDown_.load()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(33));
      // Hold across inspection and teardown: a finished/error flag must never
      // stop a replacement session, or close its driver's global state while
      // start() is opening the next stream. Audio callbacks do not take this lock.
      std::lock_guard lifecycleLock(lifecycleMutex_);
      json event;
      bool finished = false;
      int errorType = RTAUDIO_NO_ERROR;
      {
        std::lock_guard lock(sessionMutex_);
        if (session_) {
          if(session_->tunerEnabled.load()){std::array<float,2048> block{};const auto count=session_->tunerRing.pop(block.data(),block.size());for(size_t i=0;i<count;++i){session_->tunerWindow[session_->tunerCount++%2048]=block[i];}if(session_->tunerCount>=2048){std::array<float,2048> ordered{};for(unsigned i=0;i<2048;++i)ordered[i]=session_->tunerWindow[(session_->tunerCount+i)%2048];session_->pitchHz.store(arsenalPitch(ordered,double(session_->sampleRate)/std::max(1u,session_->sampleRate/12000)));}}
          const auto transport = session_->transportFrames.load();
          const auto sourcePosition = session_->startPositionMs + transport * 1000.0 / session_->sampleRate * session_->playbackRate;
          const auto countInFrames = session_->countInFrames();
          const auto elapsed = session_->callbackFrames.load();
          const auto remainingFrames = elapsed < countInFrames ? countInFrames - elapsed : 0;
          const auto beatFrames = static_cast<std::uint64_t>(std::max(1.0, 60.0 / session_->bpm / session_->playbackRate * session_->sampleRate));
          event = {{"event", "meter"}, {"data", {
            {"diagnostics", session_->diagnostics.snapshot()},
            {"callbackRealtimePriority", session_->callbackRealtimePriority.load()},
            {"timeline", session_->timeline ? session_->timeline->state(true) : json(nullptr)},
            {"plugin", session_->plugin ? json{{"deadlineMisses", session_->plugin->misses.load()},
              {"queueOverflows", session_->plugin->overflows.load()}, {"invalidSamples", session_->plugin->invalid.load()},
              {"lastFaultPosition", session_->plugin->lastFaultPosition.load()}, {"latencyFrames", session_->plugin->latency()}} : json(nullptr)},
            {"pcmUnderruns", session_->pcmUnderruns.load()},
            {"clock", {{"relationship", session_->splitDevices ? "independent" : "shared"},
              {"inputAdcSeconds", session_->inputAdcSeconds.load()}, {"outputDacSeconds", session_->outputDacSeconds.load()},
              {"fifoFrames", session_->inputClock ? session_->inputClock->levelFrames.load() : 0},
              {"ratio", session_->inputClock ? session_->inputClock->ratio.load() : 1},
              {"underruns", session_->inputClock ? session_->inputClock->underruns.load() : 0},
              {"overflows", session_->inputClock ? session_->inputClock->overflows.load() : 0},
              {"latencyFrames", session_->inputClock ? session_->inputClock->latencyFrames() : 0}}},
            {"peak", {session_->peak[0].exchange(0), session_->peak[1].exchange(0)}},
            {"rms", {session_->rms[0].exchange(0), session_->rms[1].exchange(0)}}, {"clipped", session_->clipped.exchange(false)},
            {"sourcePositionMs", sourcePosition}, {"countInRemaining", remainingFrames ? static_cast<unsigned>((remainingFrames + beatFrames - 1) / beatFrames) : 0},
            {"recording", session_->recording.load()}, {"paused", session_->paused.load()},
            {"captureFrames", session_->inputFrames.load()}, {"outputPeak", session_->outputPeak.exchange(0)}, {"xruns", session_->xruns.load()},
            {"tunerActive",session_->tunerEnabled.load()},{"tunerHz",session_->pitchHz.load()},{"dspLoad",session_->dspLoad.load()},{"dspLatencyMs",session_->publishedEffects.load()?session_->publishedEffects.load()->latency()*1000.0/session_->sampleRate:0.0}
          }}};
          finished = session_->finished.load();
          errorType = session_->errorType.load();
          if (session_->writeOverflow.load()) errorType = -1;
          if (session_->backingUnderflow.load()) errorType = -2;
        }
      }
      if (!event.empty()) emit(event);
      if (errorType != RTAUDIO_NO_ERROR) {
        const auto capture = stopSession(false);
        emit({{"event", "error"}, {"data", {{"error",
          errorType == -1 ? "CAPTURE_WRITE_OVERFLOW"
          : errorType == -2 ? "BACKING_STREAM_UNDERRUN"
          : errorType == RTAUDIO_DEVICE_DISCONNECT ? "DEVICE_DISCONNECTED"
          : "AUDIO_DRIVER_ERROR"
        }, {"evidence", {{"driverErrorCode", errorType}}}, {"capture", capture}}}});
        continue;
      }
      // stopSession atomically removes the active session, so this cannot emit
      // twice. Avoid carrying a finished flag across two very short sessions.
      if (finished) stopSession(true);
    }
  }
  std::mutex sessionMutex_;
  std::recursive_mutex lifecycleMutex_;
  std::unique_ptr<Session> session_;
  std::atomic<bool> shuttingDown_{false};
  std::thread eventThread_;
  bool simulate_ = false;
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
  bool portAudioInitialized_ = false;
#endif
};
} // namespace

int runMain(int argc, char** argv) {
  if (argc == 2 && std::string(argv[1]) == "--recording-stream") return bb::runRecordingStream();
  if (argc == 2 && std::string(argv[1]) == "--lan-pcm") return bb::runLanPcm();
  if(argc==3&&std::string(argv[1])=="--validate-effects"){
    try{std::ifstream manifest(pathFromUtf8(argv[2]));json job;manifest>>job;bb::Effects effects(job.at("prepared"),job.value("sampleRate",48000u));std::array<float,2048> input{},output{};effects.process(input.data(),output.data(),1024,2);for(auto x:output)if(!std::isfinite(x))throw std::runtime_error("NONFINITE_MODEL_OUTPUT");std::cout<<"{\"ok\":true}";return 0;}catch(const std::exception& e){std::cerr<<e.what();return 1;}
  }
  if(argc == 3 && std::string(argv[1]) == "--render-effects") {
    try {
      std::ifstream manifest(pathFromUtf8(argv[2])); json job; manifest >> job;
      WaveStream input(pathFromUtf8(job.at("input").get<std::string>()));
      bb::Effects effects(job.at("prepared"),input.sampleRate());
      const size_t tail=size_t(job.value("tailSeconds",0.)*input.sampleRate());
      size_t skip=effects.latency(),remaining=input.totalFrames(),zeros=tail+skip;
      WaveWriter result(pathFromUtf8(job.at("output").get<std::string>()),input.sampleRate(),2);
      std::vector<float> source(4096*input.channels()),output(4096*2);
      auto write=[&](size_t frames){const size_t discard=std::min(skip,frames);skip-=discard;if(frames>discard)while(!result.write(output.data()+discard*2,(frames-discard)*2)){if(!result.healthy())throw std::runtime_error("EXPORT_WRITE_FAILED");std::this_thread::sleep_for(std::chrono::milliseconds(1));}};
      while(remaining){const auto n=std::min(size_t(4096),remaining);size_t filled=0;while(filled<n*input.channels()){auto read=input.read(source.data()+filled,n*input.channels()-filled);filled+=read;if(!read){if(!input.healthy())throw std::runtime_error("BACKING_EARLY_EOF");std::this_thread::sleep_for(std::chrono::milliseconds(1));}}effects.process(source.data(),output.data(),unsigned(n),input.channels());write(n);remaining-=n;}
      while(zeros){const auto n=std::min(size_t(4096),zeros);effects.process(nullptr,output.data(),unsigned(n),input.channels());write(n);zeros-=n;}result.close();input.close();if(!result.healthy())throw std::runtime_error("EXPORT_WRITE_FAILED");
      return 0;
    } catch(const std::exception& e) {std::cerr<<e.what()<<std::endl;return 1;}
  }
  if (argc > 1 && std::string(argv[1]) == "--pitch") {
    json result;
    try {
      if (argc != 5) throw std::runtime_error("PITCH_USAGE:--pitch input.wav output.wav semitones");
      std::size_t parsed = 0;
      const std::string value = argv[4];
      const auto semitones = std::stoi(value, &parsed);
      if (parsed != value.size()) throw std::runtime_error("PITCH_SEMITONES_INVALID");
      result = pitchShiftFile(pathFromUtf8(argv[2]), pathFromUtf8(argv[3]), semitones);
      emit({{"ok", true}, {"result", result}});
      return 0;
    } catch (const std::exception& error) {
      if (argc > 3) {
        std::error_code ignored;
        fs::remove(pathFromUtf8(argv[3]), ignored);
      }
      emit({{"ok", false}, {"error", error.what()}});
      return 1;
    }
  }
  if (argc > 1 && std::string(argv[1]) == "--self-test") {
    Session session;
    session.sampleRate = 48000;
    session.bufferFrames = 128;
    session.inputChannels = 2;
    session.outputChannels = 2;
    session.playbackRate = 1;
    session.bpm = 120;
    session.metronome = true;
    session.countInBeats = 4;
    session.backing = WaveData{48000, 2, std::vector<float>(48000 * 2, 0.0f)};
    std::vector<float> input(session.bufferFrames * session.inputChannels, 0.0f);
    std::vector<float> output(session.bufferFrames * session.outputChannels, 0.0f);
    for (unsigned frame = 0; frame < session.bufferFrames; ++frame) {
      input[frame * 2] = 0.25f;
      input[frame * 2 + 1] = -0.125f;
    }
    const auto countInResult = audioCallback(output.data(), input.data(), session.bufferFrames, 0, 0, &session);
    const bool countInSilent = countInResult == 0 && session.transportFrames.load() == 0
      && session.inputFrames.load() == 0 && !session.recording.load();
    session.callbackFrames.store(session.countInFrames());
    const auto recordingResult = audioCallback(output.data(), input.data(), session.bufferFrames, 0, RTAUDIO_INPUT_OVERFLOW, &session);
    const bool channelMapping = recordingResult == 0 && session.transportFrames.load() == session.bufferFrames
      && std::abs(session.peak[0].load() - 0.25f) < 0.0001f && std::abs(session.peak[1].load() - 0.125f) < 0.0001f;
    const bool xrunCounted = session.xruns.load() == 1;
    bool signalsmithPitch = false;
    try {
      WaveData tone{48000, 2, std::vector<float>(48000 * 2)};
      for (std::size_t frame = 0; frame < 48000; ++frame) {
        const auto sample = static_cast<float>(0.2 * std::sin(2 * kPi * 440 * frame / 48000));
        tone.samples[frame * 2] = sample;
        tone.samples[frame * 2 + 1] = sample;
      }
      const auto shifted = pitchShiftSamples(std::move(tone), 12);
      double energy = 0;
      for (const auto sample : shifted.samples) energy += sample * sample;
      signalsmithPitch = shifted.samples.size() == 48000 * 2 && std::isfinite(energy) && energy > 1;
    } catch (...) {
      signalsmithPitch = false;
    }
    const auto firstDeviceId = deviceId("asio", 7, "Interface A");
    const auto replacementDeviceId = deviceId("asio", 7, "Interface B");
    const bool deviceIdentity = firstDeviceId != replacementDeviceId
      && parseDeviceId(firstDeviceId) == 7u && parseDeviceId("asio:7") == 7u
      && !parseDeviceId("asio:not-a-number");
    const std::string unicodeName = "Apple: 麦克风 🎤";
    const std::string invalidName = std::string("Microphone: ") + static_cast<char>(0xA1);
    const auto encodedDevices = json::parse(encodeMessage({{"result", json::array({
      {{"name", unicodeName}}, {{"name", invalidName}}, {{"name", "USB Audio"}}
    })}}));
    const bool deviceNameEncoding = encodedDevices["result"].size() == 3
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
      && endpointIdUtf8(L"Apple: 麦克风 🎤") == unicodeName
      && endpointIdUtf8(nullptr).empty() && endpointIdUtf8(L"\xD800").empty()
#endif
      && encodedDevices["result"][0]["name"] == unicodeName
      && encodedDevices["result"][1]["name"] == "Microphone: \xEF\xBF\xBD"
      && encodedDevices["result"][2]["name"] == "USB Audio"
      && json::parse(encodeMessage({{"error", invalidName}}))["error"] == "Microphone: \xEF\xBF\xBD";
    const bool ok = countInSilent && channelMapping && xrunCounted && signalsmithPitch && deviceIdentity && deviceNameEncoding;
    emit({{"ok", ok}, {"name", "bandbuddy-audio-host"}, {"protocolVersion", 2},
      {"tests", {{"countInDoesNotRecord", countInSilent}, {"channelMapping", channelMapping}, {"xrunCounted", xrunCounted},
        {"signalsmithPitch", signalsmithPitch}, {"deviceIdentity", deviceIdentity}, {"deviceNameEncoding", deviceNameEncoding}}}});
    return ok ? 0 : 1;
  }
  const bool simulate = argc > 1 && std::string(argv[1]) == "--simulate";
  const std::string probeBackend = argc == 3 && std::string(argv[1]) == "--probe-backend" ? argv[2] : "";
  std::cerr << encodeMessage({{"stage", "host-ready"}, {"protocol", 2}, {"build", __DATE__ " " __TIME__},
    {"rtaudio", RtAudio::getVersion()}, {"probeBackend", probeBackend}
#ifdef BANDBUDDY_PORTAUDIO_WASAPI
    , {"portaudio", Pa_GetVersionText()}
#endif
  }) << std::endl;
  Host host(simulate);
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    json request;
    try {
      request = json::parse(line);
      const auto id = request.value("id", 0);
      const auto method = request.value("method", "");
      const auto params = request.value("params", json::object());
      if (method == "devices" || method == "start" || method == "startTest" || method == "stop" || method == "stopTest" || method == "shutdown") {
        std::cerr << encodeMessage({{"stage", method}, {"backend", params.value("backend", probeBackend)},
          {"sampleRate", params.value("sampleRate", 0)}, {"inputDeviceId", params.value("inputDeviceId", "")},
          {"outputDeviceId", params.value("outputDeviceId", "")}}) << std::endl;
      }
      json result;
      if (method == "devices") result = host.devices(params.value("backend", probeBackend));
      else if (method == "start") result = host.start(params, false);
      else if (method == "prepareOutputDevice") result = simulate ? false : prepareLoopbackOutput(params.at("deviceName"));
      else if (method == "startTest") result = host.start(params, true);
      else if (method == "effects") result = host.updateEffects(params);
      else if (method == "arsenalQuick") result = host.quickCommand(params);
      else if (method == "arsenalPcm") result = host.feedPcm(params);
      else if (method == "timeline") result = host.timeline(params);
      else if (method == "capabilities") result = {{"protocol", 2}, {"nativeTimeline", true}, {"pluginIpc", bb::ipc::version}, {"outputProtection", true}};
      else if (method == "pause") result = host.pauseSession();
      else if (method == "resume") result = host.resumeSession();
      else if (method == "stop" || method == "stopTest" || method == "cancel") result = host.stopSession(false);
      else if (method == "shutdown") { host.stopSession(false); result = true; emit({{"id", id}, {"ok", true}, {"result", result}}); break; }
      else throw std::runtime_error("UNKNOWN_METHOD");
      emit({{"id", id}, {"ok", true}, {"result", result}});
    } catch (const std::exception& error) {
      const auto params = request.value("params", json::object());
      emit({{"id", request.value("id", 0)}, {"ok", false}, {"error", error.what()}, {"evidence", {
        {"operation", request.value("method", "unknown")}, {"message", error.what()},
        {"backend", params.value("backend", probeBackend)}, {"sampleRate", params.value("sampleRate", 0)},
        {"inputDeviceId", params.value("inputDeviceId", json(nullptr))}, {"outputDeviceId", params.value("outputDeviceId", json(nullptr))}
      }}});
    }
  }
  return 0;
}

#ifdef _WIN32
// The narrow CRT argv uses the system code page and loses Chinese/emoji paths.
int wmain(int argc, wchar_t** argv) {
  std::vector<std::string> arguments;
  arguments.reserve(argc);
  for (int index = 0; index < argc; ++index) {
    const auto utf8 = fs::path(argv[index]).u8string();
    arguments.emplace_back(utf8.begin(), utf8.end());
  }
  std::vector<char*> pointers;
  for (auto& argument : arguments) pointers.push_back(argument.data());
  return runMain(argc, pointers.data());
}
#else
int main(int argc, char** argv) { return runMain(argc, argv); }
#endif
