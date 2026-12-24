#pragma once

#include "wave.hpp"
#include <onnxruntime_cxx_api.h>
#include <cmath>
#include <numbers>
#include <string_view>

namespace separation {
constexpr int Window = SampleRate * 7;
constexpr int Stride = Window * 3 / 4;
constexpr int Train = SampleRate * 78 / 10;
constexpr int N = 4096;
constexpr int Bins = N / 2;
constexpr int Hop = N / 4;
constexpr int Pad = Hop * 3 / 2;
constexpr int Frames = (Train + Hop-1) / Hop;
constexpr int Plane = Bins * Frames;
constexpr int Sources = 6;
// The tensor order comes from htdemucs_6s, not from the mixer display order.
constexpr const char* Names[Sources] = {"drums", "bass", "other", "vocals", "guitar", "piano"};

struct Complex {
    float re, im;
};

// Both directions use orthonormal scaling. The real spectrogram is packed as
// [L.real, L.imag, R.real, R.imag] without the Nyquist bin, frequency first.
class Transform {
    std::array<int, N> reversed{};
    std::array<Complex, Bins> roots{};
    std::array<float, N> hann{};
    std::array<Complex, N> scratch{};
    std::vector<float> norm = std::vector<float>(Window);
    std::vector<float> inverse = std::vector<float>(Window);

    template<bool Inverse>
    void fft() {
        for (int i = 0; i < N; ++i)
            if (i < reversed[i]) std::swap(scratch[i], scratch[reversed[i]]);
        for (int half = 1; half < N; half *= 2) {
            const int step = N / (2*half);
            for (int base = 0; base < N; base += 2*half) {
                for (int j = 0; j < half; ++j) {
                    const auto a = scratch[base+j], b = scratch[base+j+half];
                    const auto [c, s] = roots[j*step];
                    const float imag = Inverse ? s : -s;
                    const float re = b.re*c - b.im*imag;
                    const float im = b.re*imag + b.im*c;
                    scratch[base+j] = {a.re+re, a.im+im};
                    scratch[base+j+half] = {a.re-re, a.im-im};
                }
            }
        }
    }

public:
    Transform() {
        for (int i = 0; i < N; ++i) {
            reversed[i] = (reversed[i/2] >> 1) | ((i & 1) * Bins);
            const double phase = 2 * std::numbers::pi * i / N;
            if (i < Bins) roots[i] = {static_cast<float>(std::cos(phase)), static_cast<float>(std::sin(phase))};
            hann[i] = static_cast<float>(0.5 - 0.5*std::cos(phase));
        }
        // HTDemucs pads the iSTFT with two empty frames at both edges. Their
        // windows contribute only to the denominator of the overlap-add.
        for (int t = -2; t < Frames+2; ++t) {
            const int pos = t*Hop-Pad;
            for (int j = std::max(0, -pos); j < std::min(N, Window-pos); ++j)
                norm[pos+j] += hann[j] * hann[j];
        }
        for (auto& n : norm) {
            require(n > 0, "Invalid iSTFT normalization");
            n = 1.0f / (64.0f*n);
        }
    }

    void analyze(const float* input, float* packed) {
        static_assert(N == 64*64 && Train - Window > N);
        // The graph pads 7 s to 7.8 s on the right. Two outer frames removed
        // from centered STFT cancel its center pad, leaving 1536 reflected samples.
        for (int t = 0; t < Frames; ++t) {
            for (int j = 0; j < N; ++j) {
                const int i = std::abs(t*Hop - Pad + j);
                scratch[j] = {i < Window ? input[i]*hann[j] : 0.0f, 0.0f};
            }
            fft<false>();
            for (int f = 0; f < Bins; ++f) {
                packed[f*Frames+t] = scratch[f].re / 64.0f;
                packed[Plane+f*Frames+t] = scratch[f].im / 64.0f;
            }
        }
    }

    const float* synthesize(const float* packed, const float* time) {
        std::fill(inverse.begin(), inverse.end(), 0.0f);
        for (int t = 0; t < Frames; ++t) {
            const int pos = t*Hop-Pad;
            if (pos >= Window) break;
            for (int f = 0; f < Bins; ++f) {
                const float re = packed[f*Frames+t], im = packed[Plane+f*Frames+t];
                scratch[f] = {re, im};
                if (f) scratch[N-f] = {re, -im};
            }
            scratch[Bins] = {};
            fft<true>();
            for (int j = std::max(0,-pos); j < std::min(N,Window-pos); ++j)
                inverse[pos+j] += scratch[j].re * hann[j];
        }
        for (int i = 0; i < Window; ++i)
            inverse[i] = time[i] + inverse[i]*norm[i];
        return inverse.data();
    }
};

class Model {
    Ort::Env env{ORT_LOGGING_LEVEL_WARNING, "bandbuddy-separate"};
    Ort::Session session{nullptr};
    Transform transform;
    std::vector<float> spectrum = std::vector<float>(4*Plane);
    std::vector<Ort::Value> results;
    static constexpr const char* inputs[] = {"waveform", "packed_spectrum"};
    static constexpr const char* outputs[] = {"spectral", "temporal"};

    void validate(bool input, size_t idx, const std::vector<int64_t>& expected) {
        Ort::AllocatorWithDefaultOptions allocator;
        const auto name = input ? session.GetInputNameAllocated(idx, allocator)
                                : session.GetOutputNameAllocated(idx, allocator);
        const auto type = input ? session.GetInputTypeInfo(idx) : session.GetOutputTypeInfo(idx);
        const auto tensor = type.GetTensorTypeAndShapeInfo();
        require(std::string_view(name.get()) == (input ? inputs[idx] : outputs[idx]) &&
                tensor.GetElementType() == ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT &&
                tensor.GetShape() == expected, "Unexpected HTDemucs graph signature");
    }

public:
    std::vector<float> wave = std::vector<float>(2*Window);

    explicit Model(const fs::path& graph) {
        env.DisableTelemetryEvents();
        Ort::SessionOptions options;
        options.SetIntraOpNumThreads(2);
        options.SetInterOpNumThreads(1);
        options.SetExecutionMode(ExecutionMode::ORT_SEQUENTIAL);
        options.AddConfigEntry("session.intra_op.allow_spinning", "0");
        session = Ort::Session(env, graph.c_str(), options);
        require(session.GetInputCount() == 2 && session.GetOutputCount() == 2, "Incorrect ONNX graph");
        validate(true, 0, {1,2,Window});
        validate(true, 1, {1,4,Bins,Frames});
        validate(false, 0, {1,Sources,4,Bins,Frames});
        validate(false, 1, {1,Sources,2,Window});
    }

    void run() {
        for (int ch = 0; ch < 2; ++ch)
            transform.analyze(wave.data()+ch*Window, spectrum.data()+ch*2*Plane);
        const auto mem = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
        constexpr int64_t shape[] = {1,2,Window}, specShape[] = {1,4,Bins,Frames};
        Ort::Value args[] = {
            Ort::Value::CreateTensor<float>(mem, wave.data(), wave.size(), shape, 3),
            Ort::Value::CreateTensor<float>(mem, spectrum.data(), spectrum.size(), specShape, 4)
        };
        results.clear();
        results = session.Run(Ort::RunOptions{nullptr}, inputs, args, 2, outputs, 2);
        for (const auto& tensor : results) {
            const auto values = tensor.GetTensorData<float>();
            const auto count = tensor.GetTensorTypeAndShapeInfo().GetElementCount();
            require(std::all_of(values, values+count, [](float v){return std::isfinite(v);}),
                    "Non-finite HTDemucs output");
        }
    }

    const float* channel(int stem, int ch) {
        const int index = stem*2+ch;
        return transform.synthesize(results[0].GetTensorData<float>() + index * 2 * Plane,
                                    results[1].GetTensorData<float>() + index * Window);
    }
};
} // namespace separation
