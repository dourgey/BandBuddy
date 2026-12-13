#include "dsp.hpp"
#include "net.hpp"

#include <algorithm>
#include <complex>
#include <cstdio>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#if defined(_WIN32)
#include <intrin.h>
#define BB_EXPORT extern "C" __declspec(dllexport)
#else
#define BB_EXPORT extern "C" __attribute__((visibility("default")))
#endif

namespace {
constexpr int channels = srf::kChannels * srf::kStemCount;
static_assert(channels == 8 && srf::kSampleRate == 48000);

srf::StreamConfig config(int tokens, const std::string& device) {
    if (tokens != 2 && tokens != 4 && tokens != 6) throw std::invalid_argument("Invalid S' step");
    return {tokens, 1, tokens == 6 ? 9 : 7, 50, 12, device != "cpu"};
}

std::string backend(const std::string& device) {
#if defined(_WIN32)
    int cpu[4];
    __cpuid(cpu, 1);
    constexpr int required = (1 << 12) | (1 << 27) | (1 << 28);
    if ((cpu[2] & required) != required || (_xgetbv(0) & 6) != 6)
        throw std::runtime_error("S' requires AVX2 and FMA");
    __cpuidex(cpu, 7, 0);
    if (!(cpu[1] & (1 << 5))) throw std::runtime_error("S' requires AVX2");
    if (device == "vulkan") return "gpu";
#elif defined(__APPLE__)
    if (device == "metal") return "metal";
#endif
    if (device == "cpu") return device;
    throw std::invalid_argument("Unsupported S' backend");
}

// A single synchronous inference step on the worker thread. Never insert a
// second playback clock or zero-pad the producer while lookahead accumulates.
class Stream {
    const int hop;
    srf::SubRoFormerNet network;
    std::unique_ptr<srf::StreamingAnalysis> analysis;
    std::unique_ptr<srf::StreamingSynthesis> synthesis;
    std::vector<float> planar;
    std::vector<std::complex<float>> estimates;

public:
    Stream(const char* file, int tokens, const char* device)
        : hop(tokens * srf::kSamplesPerToken),
          network(file, config(tokens, device), backend(device)), planar(hop * 2) {
        auto filters = srf::SubRoFormerNet::load_dsp_weights(file);
        if (filters.sb_w.size() != 48000 * srf::kBands || filters.sb_up.size() != 12000 ||
            filters.sb_f_center.size() != srf::kBands) throw std::runtime_error("Invalid S' filters");
        auto bank = srf::build_bank_symmetric(filters.sb_w.data(), 48000, 62);
        bank.fc.assign(filters.sb_f_center.begin(), filters.sb_f_center.end());
        analysis = std::make_unique<srf::StreamingAnalysis>(bank);
        synthesis = std::make_unique<srf::StreamingSynthesis>(filters.sb_up.data(), filters.sb_f_center.data(), 16);
    }

    void reset() {
        network.warm_rebase();
        network.reset();
        analysis->reset();
        synthesis->reset();
    }

    int process(const float* input, float* output, int frames) {
        if (frames != hop || !input || !output) throw std::invalid_argument("Invalid S' buffer");
        for (int i = 0; i < frames; ++i) {
            planar[i] = input[i * 2];
            planar[hop + i] = input[i * 2 + 1];
        }
        const auto features = analysis->push(planar.data(), hop);
        constexpr int perToken = srf::kFramesPerToken * srf::kFeatureChannels * srf::kBands;
        network.add_features(features.data(), static_cast<int>(features.size() / perToken));
        estimates.clear();
        const int emitted = network.step(estimates);
        if (!emitted) return 0;
        synthesis->push_frames(estimates.data(), emitted * srf::kFramesPerToken);
        const auto audio = synthesis->read();
        if (audio.size() > static_cast<size_t>(hop * channels) || audio.size() % channels)
            throw std::runtime_error("Invalid S' output size");
        const int count = static_cast<int>(audio.size() / channels);
        for (int lane = 0; lane < channels; ++lane)
            for (int i = 0; i < count; ++i)
                output[i * channels + lane] = audio[lane * count + i];
        return count;
    }
};

template<class F>
int checked(char* error, size_t size, F action) noexcept {
    try {
        return action();
    } catch (const std::exception& e) {
        std::snprintf(error, size, "%s", e.what());
    } catch (...) {
        std::snprintf(error, size, "Unknown S' engine failure");
    }
    return -1;
}
}

BB_EXPORT int bb_sprime_open(Stream** stream, const char* file, int tokens, const char* device,
                             char* error, size_t size) {
    return checked(error, size, [&] {
        *stream = new Stream(file, tokens, device);
        return 0;
    });
}

BB_EXPORT int bb_sprime_reset(Stream* stream, char* error, size_t size) {
    return checked(error, size, [&] { stream->reset(); return 0; });
}

BB_EXPORT int bb_sprime_step(Stream* stream, const float* input, float* output, int frames,
                             char* error, size_t size) {
    return checked(error, size, [&] { return stream->process(input, output, frames); });
}

BB_EXPORT void bb_sprime_close(Stream* stream) { delete stream; }
