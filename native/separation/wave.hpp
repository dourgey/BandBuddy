#pragma once

#include <windows.h>
#include <algorithm>
#include <array>
#include <bit>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <vector>

namespace separation {
namespace fs = std::filesystem;
using Frame = std::array<float, 2>;
static_assert(sizeof(Frame) == 8 && std::endian::native == std::endian::little);
constexpr int SampleRate = 44100;

inline void require(bool ok, const char* msg) {
    if (!ok) throw std::runtime_error(msg);
}

template<typename T>
T number(const char* ptr) {
    T value;
    std::memcpy(&value, ptr, sizeof(value));
    return value;
}

class WaveInput {
    std::ifstream file;
    int64_t start = 0;

    void readBytes(int64_t offset, char* dst, int64_t size) {
        file.seekg(offset);
        file.read(dst, size);
        require(file.good(), "Input WAV read failed");
    }

    void checkFormat(const char* fmt, int64_t size) {
        const auto tag = number<uint16_t>(fmt);
        if (tag == 0xfffe) {
            constexpr unsigned char floatGuid[] = {
                3, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113
            };
            require(size >= 40 && number<uint16_t>(fmt+16) >= 22 &&
                    number<uint16_t>(fmt+18) == 32 &&
                    std::memcmp(fmt+24, floatGuid, 16) == 0, "Expected IEEE float WAVE_FORMAT_EXTENSIBLE");
        } else {
            require(tag == 3, "Expected IEEE float WAV");
        }
        require(number<uint16_t>(fmt+2) == 2 && number<uint32_t>(fmt+4) == SampleRate &&
                number<uint32_t>(fmt+8) == SampleRate*sizeof(Frame) &&
                number<uint16_t>(fmt+12) == sizeof(Frame) && number<uint16_t>(fmt+14) == 32,
                "Expected 44100 Hz stereo pcm_f32le WAV");
    }

public:
    int64_t frames = 0;

    explicit WaveInput(const fs::path& path) : file(path, std::ios::binary | std::ios::ate) {
        require(file.is_open(), "Cannot open input WAV");
        const int64_t length = file.tellg();
        require(length >= 12, "Truncated WAV header");
        char header[40]{};
        readBytes(0, header, 12);
        const bool rf64 = std::memcmp(header, "RF64", 4) == 0;
        require((rf64 || std::memcmp(header, "RIFF", 4) == 0) &&
                std::memcmp(header+8, "WAVE", 4) == 0, "Input is not RIFF/RF64 WAV");
        bool hasFormat = false;
        int64_t rf64DataBytes = -1;
        for (int64_t pos = 12; pos <= length-8;) {
            readBytes(pos, header, 8);
            pos += 8;
            const bool data = std::memcmp(header, "data", 4) == 0;
            int64_t size = number<uint32_t>(header+4);
            if (data && rf64 && size == UINT32_MAX) size = rf64DataBytes;
            require(size >= 0 && size <= length-pos, "Truncated WAV chunk");
            if (rf64 && std::memcmp(header, "ds64", 4) == 0) {
                require(size >= 28, "Invalid RF64 size chunk");
                readBytes(pos, header, 28);
                rf64DataBytes = number<int64_t>(header+8);
            } else if (std::memcmp(header, "fmt ", 4) == 0) {
                require(size >= 16, "Invalid WAV fmt chunk");
                readBytes(pos, header, std::min<int64_t>(sizeof(header), size));
                checkFormat(header, size);
                hasFormat = true;
            } else if (data) {
                require(hasFormat && size >= 2*sizeof(Frame) && size % sizeof(Frame) == 0, "Invalid WAV data size");
                frames = size / sizeof(Frame);
                start = pos;
                return;
            }
            pos += size + (size & 1);
        }
        throw std::runtime_error("Missing WAV data");
    }

    void read(int64_t offset, Frame* dst, int64_t count) {
        require(offset >= 0 && count >= 0 && offset <= frames-count, "Input frame out of bounds");
        if (count) readBytes(start + offset*8, reinterpret_cast<char*>(dst), count*8);
    }
};

class WaveOutput {
    HANDLE file = INVALID_HANDLE_VALUE;
    fs::path temp, final;
    bool created = false, renamed = false, released = false;
    int64_t expected = 0;

    void bytes(const void* data, DWORD size) {
        DWORD written = 0;
        require(WriteFile(file, data, size, &written, nullptr) && written == size, "Output WAV write failed");
    }
    void id(const char* name) { bytes(name, 4); }
    void u16(uint16_t n) { bytes(&n, sizeof(n)); }
    void u32(uint32_t n) { bytes(&n, sizeof(n)); }
    void u64(uint64_t n) { bytes(&n, sizeof(n)); }

public:
    WaveOutput() = default;
    WaveOutput(const WaveOutput&) = delete;
    WaveOutput& operator=(const WaveOutput&) = delete;
    ~WaveOutput() {
        if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
        if (created && !released) DeleteFileW((renamed ? final : temp).c_str());
    }

    void open(const fs::path& path, int64_t frames) {
        final = path;
        temp = final;
        temp += L".part";
        file = CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                           FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        require(file != INVALID_HANDLE_VALUE, "Cannot create output WAV");
        created = true;
        const uint64_t size = frames * sizeof(Frame);
        const bool rf64 = size+48 > UINT32_MAX;
        expected = size + (rf64 ? 92 : 56);
        id(rf64 ? "RF64" : "RIFF");
        u32(rf64 ? UINT32_MAX : static_cast<uint32_t>(expected-8));
        id("WAVE");
        if (rf64) {
            id("ds64"); u32(28); u64(expected-8); u64(size); u64(frames); u32(0);
        }
        id("fmt "); u32(16); u16(3); u16(2); u32(SampleRate);
        u32(SampleRate*sizeof(Frame)); u16(sizeof(Frame)); u16(32);
        id("fact"); u32(4); u32(static_cast<uint32_t>(std::min<int64_t>(frames, UINT32_MAX)));
        id("data"); u32(rf64 ? UINT32_MAX : static_cast<uint32_t>(size));
    }
    void append(const Frame* data, int count) {
        bytes(data, static_cast<DWORD>(count*sizeof(Frame)));
    }
    void commit() {
        LARGE_INTEGER actual;
        require(GetFileSizeEx(file, &actual) && actual.QuadPart == expected, "Unexpected output frame count");
        require(CloseHandle(file) != 0, "Cannot close output WAV");
        file = INVALID_HANDLE_VALUE;
        require(MoveFileW(temp.c_str(), final.c_str()) != 0, "Cannot finalize output WAV");
        renamed = true;
    }
    // Keep ownership until all six files have been written and renamed.
    void release() { released = true; }
};
} // namespace separation
