// Compile the unmodified SDK in this test only, so its private scalar kernel
// serves as the reference without needing Vulkan, audio devices or weights.
#include "dsp.cpp"
#include "synthesis-avx2.hpp"

#include <cstdio>
#include <random>

int main() {
    using namespace srf;
    std::mt19937 random(123);
    std::uniform_real_distribution<float> sample(-1.0f, 1.0f);
    SynthState state;
    auto fill = [&](std::vector<float>& data, int count) {
        data.resize(count);
        for (float& value : data) value = sample(random);
    };

    state.n_taps = 13;
    fill(state.bank_weights, 2 * kBands * state.n_taps * K_SYNTH_PHASE);
    // Partial startup, then two, four and six tokens with history.
    for (int groups : {1, 43, 64, 128, 192}) {
        const int start = groups % 3;
        const int length = start + groups + state.n_taps - 1;
        fill(state.wb_re, kBands * length * K_BATCH);
        fill(state.wb_im, kBands * length * K_BATCH);
        std::vector<float> reference(K_BATCH * groups * K_SYNTH_PHASE);
        std::vector<float> actual(reference.size(), 1.f);
        synth_kernel(state, length, start, groups, reference.data());
        bandbuddy::synthesize<kBands, K_BATCH, K_SYNTH_PHASE>(state, length, start, groups, actual.data());
        if (actual != reference) {
            std::fprintf(stderr, "Synthesis mismatch for %d groups\n", groups);
            return 1;
        }
    }
    return 0;
}
