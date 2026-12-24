#include "model.hpp"
#include <iomanip>
#include <iostream>
#include <random>
#include <string>

namespace separation {
constexpr int MaxShift = SampleRate / 2;

struct Args {
    fs::path graph, input, output;
    int offset = -1;
};

Args parse(int argc, wchar_t* argv[]) {
    Args args;
    for (int i = 1; i < argc; i += 2) {
        require(i+1 < argc, "Missing argument value");
        const std::wstring_view key(argv[i]);
        const wchar_t* value = argv[i+1];
        if (key == L"--model" && args.graph.empty()) args.graph = value;
        else if (key == L"--input" && args.input.empty()) args.input = value;
        else if (key == L"--output" && args.output.empty()) args.output = value;
        else if (key == L"--shift-offset" && args.offset < 0) {
            wchar_t* end = nullptr;
            const long offset = std::wcstol(value, &end, 10);
            require(end != value && !*end && offset >= 0 && offset <= MaxShift, "Invalid shift offset");
            args.offset = static_cast<int>(offset);
        } else throw std::runtime_error("Unknown or repeated option");
    }
    require(!args.graph.empty() && !args.input.empty() && !args.output.empty(),
            "Expected --model graph.onnx --input stereo.wav --output empty_directory");
    if (args.offset < 0) {
        std::random_device source;
        args.offset = std::uniform_int_distribution<int>(0, MaxShift)(source);
    }
    return args;
}

void progress(double p) {
    std::cout << "{\"progress\":" << p << "}" << std::endl;
}

// Equivalent to the sample standard deviation of the downmixed reference
// in demucs.api.Separator. Only one block of the input is held in RAM.
struct Stats {
    float mean;
    float scale;
};

Stats measure(WaveInput& input, Frame* block) {
    double mean = 0, m2 = 0;
    for (int64_t i = 0; i < input.frames; i += Window) {
        const int count = static_cast<int>(std::min<int64_t>(Window, input.frames-i));
        input.read(i, block, count);
        for (int j = 0; j < count; ++j) {
            const double mono = (block[j][0] + block[j][1]) * 0.5f;
            require(std::isfinite(mono), "Non-finite input WAV");
            const double delta = mono - mean;
            mean += delta/static_cast<double>(i+j+1);
            m2 += delta*(mono-mean);
        }
    }
    return {static_cast<float>(mean), static_cast<float>(std::sqrt(m2 / (input.frames-1))) + 1e-8f};
}

void separate(const Args& args) {
    require(fs::is_regular_file(args.graph), "Missing model");
    require(fs::is_regular_file(args.input), "Missing input WAV");
    WaveInput input(args.input);
    fs::create_directories(args.output);
    require(fs::is_directory(args.output) && fs::is_empty(args.output), "Output directory must be empty");
    progress(0);
    std::vector<Frame> block(Window);
    const auto stats = measure(input, block.data());
    progress(0.02);
    Model model(args.graph);
    progress(0.05);

    std::array<WaveOutput, Sources> files;
    std::array<std::vector<Frame>, Sources> buffers;
    std::array<float, Sources> peaks{};
    for (int s = 0; s < Sources; ++s) {
        buffers[s].resize(Window);
        files[s].open(args.output / (std::string(Names[s]) + ".wav"), input.frames);
    }
    std::vector<float> weights(Window), total(Window);
    for (int i = 0; i < Window; ++i)
        weights[i] = static_cast<float>(std::min(i+1, Window-i)) / (Window/2);

    const int head = MaxShift - args.offset;
    const int64_t shifted = input.frames + head;
    int64_t written = 0;
    for (int64_t pos = 0; pos < shifted; pos += Stride) {
        const int count = static_cast<int>(std::min<int64_t>(Window, shifted-pos));
        const int trim = (Window-count)/2;
        // Short final chunks include context from the parent signal, not just
        // zero padding. The prefix introduced by the random shift is cropped later.
        const int64_t start = pos - head - trim;
        const int64_t from = std::max<int64_t>(start, 0);
        const int64_t to = std::min<int64_t>(start+Window, input.frames);
        const int left = static_cast<int>(from-start);
        const int valid = static_cast<int>(to-from);
        require(valid > 0 && left >= 0 && left+valid <= Window, "Invalid chunk bounds");
        input.read(from, block.data(), valid);
        std::fill(model.wave.begin(), model.wave.end(), 0.0f);
        for (int i = 0; i < valid; ++i) {
            for (int ch = 0; ch < 2; ++ch) {
                const float value = (block[i][ch] - stats.mean)/stats.scale;
                require(std::isfinite(value), "Invalid normalized sample");
                model.wave[ch*Window + i+left] = value;
            }
        }
        model.run();
        const int step = std::min(Stride, count);
        const int skip = pos == 0 ? head : 0;
        for (int i = 0; i < count; ++i) total[i] += weights[i];
        for (int s = 0; s < Sources; ++s) {
            auto& sum = buffers[s];
            for (int ch = 0; ch < 2; ++ch) {
                const float* source = model.channel(s, ch) + trim;
                for (int i = 0; i < count; ++i) sum[i][ch] += source[i]*weights[i];
            }
            for (int i = skip; i < step; ++i) {
                for (float& sample : sum[i]) {
                    sample = (sample/total[i])*stats.scale + stats.mean;
                    require(std::isfinite(sample), "Non-finite synthesized sample");
                    peaks[s] = std::max(peaks[s], std::abs(sample));
                }
            }
            files[s].append(sum.data()+skip, step-skip);
            // Only the overlap is relevant to the next forward pass.
            std::memmove(sum.data(), sum.data()+step, (count-step)*sizeof(Frame));
            std::fill(sum.begin()+count-step, sum.end(), Frame{});
        }
        std::memmove(total.data(), total.data()+step, (count-step)*sizeof(float));
        std::fill(total.begin()+count-step, total.end(), 0.0f);
        written += step-skip;
        progress(0.05 + 0.94*static_cast<double>(written)/static_cast<double>(input.frames));
    }
    require(written == input.frames, "Invalid synthesized frame count");
    for (auto& file : files) file.commit();
    for (auto& file : files) file.release();
    progress(1);
    std::cout << std::setprecision(std::numeric_limits<float>::max_digits10)
              << "{\"frames\":" << written << ",\"peaks\":{";
    for (int i = 0; i < Sources; ++i)
        std::cout << (i ? ",\"" : "\"") << Names[i] << "\":" << peaks[i];
    std::cout << "}}" << std::endl;
}
} // namespace separation

int wmain(int argc, wchar_t* argv[]) {
    try {
        if (argc == 2 && std::wstring_view(argv[1]) == L"--version") {
            std::cout << "{\"runner\":1,\"onnxruntime\":\"" << OrtGetApiBase()->GetVersionString()
                      << "\",\"device\":\"cpu\",\"threads\":2}" << std::endl;
            return 0;
        }
        separation::separate(separation::parse(argc, argv));
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "bandbuddy-separate: " << e.what() << std::endl;
        return 1;
    }
}
