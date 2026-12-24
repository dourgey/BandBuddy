#pragma once

#include <algorithm>
#include <cstddef>
#include <immintrin.h>

namespace bandbuddy {

// The Windows stream checks AVX2 support before constructing the filter bank.
// Keep all 64 phases (60 + padding) in registers across taps. Each vector
// follows the SDK's tap and band order with separate multiply and add.
template<int Bands, int Lanes, int Phases, class SynthState>
void synthesize(const SynthState& state, int length, int start, int groups, float* out) {
    static_assert(Phases == 64);
    constexpr int vectors = Phases / 8;
    const int taps = state.n_taps;
    std::fill_n(out, Lanes * groups * Phases, 0.0f);
    for (int band = 0; band < Bands; ++band) {
        const float* kr = state.bank_weights.data() + band * taps * Phases;
        const float* ki = kr + Bands * taps * Phases;
        for (int group = 0; group < groups; ++group) {
            for (int lane = 0; lane < Lanes; ++lane) {
                const auto offset = (static_cast<std::size_t>(band) * length + start + group) * Lanes + lane;
                const float* wr = state.wb_re.data() + offset;
                const float* wi = state.wb_im.data() + offset;
                __m256 sum[vectors]{};
                for (int tap = 0; tap < taps; ++tap) {
                    const auto re = _mm256_broadcast_ss(wr + tap * Lanes);
                    const auto im = _mm256_broadcast_ss(wi + tap * Lanes);
                    for (int j = 0; j < vectors; ++j) {
                        const int p = tap * Phases + j * 8;
                        sum[j] = _mm256_add_ps(sum[j], _mm256_mul_ps(re, _mm256_loadu_ps(kr + p)));
                        sum[j] = _mm256_add_ps(sum[j], _mm256_mul_ps(im, _mm256_loadu_ps(ki + p)));
                    }
                }
                float* dst = out + (lane * groups + group) * Phases;
                for (int j = 0; j < vectors; ++j) {
                    _mm256_storeu_ps(dst + j * 8, _mm256_add_ps(_mm256_loadu_ps(dst + j * 8), sum[j]));
                }
            }
        }
    }
}

}  // namespace bandbuddy
