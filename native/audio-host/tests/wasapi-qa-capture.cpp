#include <windows.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <audiopolicy.h>
#include <endpointvolume.h>
#include <mmdeviceapi.h>
#include <functiondiscoverykeys_devpkey.h>
#include <wrl/client.h>
#include <wrl/implements.h>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;
namespace {
constexpr unsigned rate = 48000;
constexpr unsigned channels = 2;

void check(HRESULT code) {
  if (FAILED(code)) throw std::runtime_error("WASAPI HRESULT " + std::to_string(static_cast<unsigned>(code)));
}

struct ComApartment {
  ComApartment() { check(CoInitializeEx(nullptr, COINIT_MULTITHREADED)); }
  ~ComApartment() { CoUninitialize(); }
};

std::string utf8(const std::wstring& value) {
  const auto length = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  std::string result(length, '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), result.data(), length, nullptr, nullptr);
  return result;
}

ComPtr<IMMDevice> find(IMMDeviceCollection* devices, const std::wstring& fragment) {
  UINT count = 0;
  check(devices->GetCount(&count));
  ComPtr<IMMDevice> found;
  for (UINT i = 0; i < count; ++i) {
    ComPtr<IMMDevice> device;
    check(devices->Item(i, &device));
    ComPtr<IPropertyStore> properties;
    check(device->OpenPropertyStore(STGM_READ, &properties));
    PROPVARIANT value;
    PropVariantInit(&value);
    const auto status = properties->GetValue(PKEY_Device_FriendlyName, &value);
    const std::wstring name = SUCCEEDED(status) && value.vt == VT_LPWSTR ? value.pwszVal : L"";
    PropVariantClear(&value);
    if (name.empty() || FindStringOrdinal(FIND_FROMSTART, name.c_str(), -1, fragment.c_str(), -1, TRUE) < 0)
      continue;
    if (found) throw std::runtime_error("Endpoint selector is ambiguous. Use a longer friendly-name substring.");
    std::cout << "Matched " << utf8(name) << '\n';
    found = device;
  }
  if (!found) throw std::runtime_error("Endpoint selector did not match an active render device.");
  return found;
}

std::wstring endpointId(IMMDevice* endpoint) {
  LPWSTR id = nullptr;
  check(endpoint->GetId(&id));
  std::wstring result(id);
  CoTaskMemFree(id);
  return result;
}

ComPtr<IAudioClient> endpointClient(IMMDevice* endpoint) {
  ComPtr<IAudioClient> client;
  check(endpoint->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client));
  return client;
}

struct Event {
  HANDLE value = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  Event() {
    if (!value) throw std::runtime_error("Could not create capture event");
  }
  ~Event() { CloseHandle(value); }
};

class Activation final : public Microsoft::WRL::RuntimeClass<
    Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>,
    IActivateAudioInterfaceCompletionHandler, Microsoft::WRL::FtmBase> {
 public:
  Event completed;
  HRESULT result = E_UNEXPECTED;
  ComPtr<IAudioClient> client;

  HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
    HRESULT activated = E_UNEXPECTED;
    ComPtr<IUnknown> object;
    result = operation->GetActivateResult(&activated, &object);
    if (SUCCEEDED(result)) result = activated;
    if (SUCCEEDED(result)) result = object.As(&client);
    SetEvent(completed.value);
    return S_OK;
  }
};

ComPtr<IAudioClient> processClient(DWORD pid) {
  AUDIOCLIENT_ACTIVATION_PARAMS config{};
  config.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  config.ProcessLoopbackParams.TargetProcessId = pid;
  config.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
  PROPVARIANT parameters;
  PropVariantInit(&parameters);
  parameters.vt = VT_BLOB;
  parameters.blob.cbSize = sizeof(config);
  parameters.blob.pBlobData = reinterpret_cast<BYTE*>(&config);
  auto handler = Microsoft::WRL::Make<Activation>();
  if (!handler) throw std::runtime_error("Could not create process capture callback");
  ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
  check(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient),
    &parameters, handler.Get(), &operation));
  if (WaitForSingleObject(handler->completed.value, 5000) != WAIT_OBJECT_0)
    throw std::runtime_error("Timed out activating process loopback");
  check(handler->result);
  return handler->client;
}

struct Capture {
  ComPtr<IAudioClient> client;
  ComPtr<IAudioCaptureClient> reader;
  std::ofstream file;
  std::vector<float> samples;
  uint64_t frames = 0;
  bool started = false;
  bool processLoopback = false;
  Event packetReady;

  Capture(ComPtr<IAudioClient> audioClient, const std::filesystem::path& path, bool process = false)
    : client(std::move(audioClient)), file(path, std::ios::binary), processLoopback(process) {
    if (!file) throw std::runtime_error("Could not create capture file");
    WAVEFORMATEX format{};
    format.wFormatTag = process ? WAVE_FORMAT_PCM : WAVE_FORMAT_IEEE_FLOAT;
    format.nChannels = channels;
    format.nSamplesPerSec = rate;
    format.wBitsPerSample = process ? 16 : 32;
    format.nBlockAlign = channels * format.wBitsPerSample / 8;
    format.nAvgBytesPerSec = rate * format.nBlockAlign;
    const DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
      (process ? AUDCLNT_STREAMFLAGS_EVENTCALLBACK : AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY);
    check(client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, process ? 0 : 1000000, 0, &format, nullptr));
    if (process) check(client->SetEventHandle(packetReady.value));
    check(client->GetService(IID_PPV_ARGS(&reader)));
    UINT32 bufferFrames = 0;
    check(client->GetBufferSize(&bufferFrames));
    // The virtual process stream can return several Windows Audio Engine
    // periods in one packet despite a smaller nominal endpoint buffer.
    samples.resize(std::max<unsigned>(bufferFrames, process ? rate : 0) * channels);
    file.write("BBWASP01", 8);
  }

  void start() {
    check(client->Start());
    started = true;
  }

  void drain() {
    UINT32 count = 0;
    check(reader->GetNextPacketSize(&count));
    while (count) {
      BYTE* packet = nullptr;
      DWORD flags = 0;
      UINT64 position = 0, qpc = 0;
      const auto status = reader->GetBuffer(&packet, &count, &flags, &position, &qpc);
      check(status);
      if (status == AUDCLNT_S_BUFFER_EMPTY) break;
      const auto length = count * channels;
      if (length > samples.size()) {
        check(reader->ReleaseBuffer(count));
        throw std::runtime_error("Capture packet exceeds scratch buffer: " + std::to_string(count) + " frames");
      }
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) std::fill_n(samples.begin(), length, 0.f);
      else if (processLoopback) {
        const auto* pcm = reinterpret_cast<const int16_t*>(packet);
        for (size_t i = 0; i < length; ++i) samples[i] = pcm[i] / 32768.f;
      } else std::memcpy(samples.data(), packet, length * sizeof(float));
      check(reader->ReleaseBuffer(count));
      file.write(reinterpret_cast<const char*>(&qpc), sizeof(qpc));
      file.write(reinterpret_cast<const char*>(&count), sizeof(count));
      file.write(reinterpret_cast<const char*>(&flags), sizeof(flags));
      file.write(reinterpret_cast<const char*>(samples.data()), length * sizeof(float));
      if (!file) throw std::runtime_error("Could not write capture packet");
      frames += count;
      check(reader->GetNextPacketSize(&count));
    }
  }

  ~Capture() { if (started) client->Stop(); }
};

std::vector<int16_t> readWav(const std::filesystem::path& path) {
  std::ifstream file(path, std::ios::binary);
  char header[44]{};
  file.read(header, sizeof(header));
  const auto field = [&](int index, int bytes) {
    uint32_t value = 0;
    for (int i = 0; i < bytes; ++i) value |= uint32_t(static_cast<unsigned char>(header[index + i])) << (8 * i);
    return value;
  };
  const auto payload = field(40, 4);
  if (!file || std::memcmp(header, "RIFF", 4) || std::memcmp(header + 8, "WAVEfmt ", 8) ||
      field(16, 4) != 16 || field(20, 2) != 1 || field(22, 2) != channels || field(24, 4) != rate ||
      field(34, 2) != 16 || std::memcmp(header + 36, "data", 4) || !payload ||
      payload % (channels * sizeof(int16_t)) || payload > rate * channels * sizeof(int16_t) * 120)
    throw std::runtime_error("Use the 48 kHz stereo PCM16 WAV produced by wasapi-qa.py prepare");
  std::vector<int16_t> samples(payload / sizeof(int16_t));
  file.read(reinterpret_cast<char*>(samples.data()), payload);
  if (!file) throw std::runtime_error("Truncated reference WAV");
  return samples;
}

void play(IMMDevice* endpoint, const std::vector<int16_t>& samples, const std::filesystem::path& cue) {
  if (std::filesystem::exists(cue)) throw std::runtime_error("Use a new playback cue file");
  ComPtr<IAudioClient> client;
  ComPtr<IAudioRenderClient> writer;
  check(endpoint->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client));
  WAVEFORMATEX format{};
  format.wFormatTag = WAVE_FORMAT_PCM;
  format.nChannels = channels;
  format.nSamplesPerSec = rate;
  format.wBitsPerSample = 16;
  format.nBlockAlign = channels * sizeof(int16_t);
  format.nAvgBytesPerSec = rate * format.nBlockAlign;
  check(client->Initialize(AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, 1000000, 0, &format, nullptr));
  check(client->GetService(IID_PPV_ARGS(&writer)));
  UINT32 capacity = 0;
  check(client->GetBufferSize(&capacity));
  const auto frames = static_cast<unsigned>(samples.size() / channels);
  unsigned submitted = 0;
  const auto write = [&](unsigned available) {
    const auto count = std::min(available, frames - submitted);
    if (!count) return;
    BYTE* packet = nullptr;
    check(writer->GetBuffer(count, &packet));
    std::memcpy(packet, samples.data() + submitted * channels, count * format.nBlockAlign);
    check(writer->ReleaseBuffer(count, 0));
    submitted += count;
  };
  write(capacity);
  check(client->Start());
  struct PlaybackScope {
    IAudioClient* client;
    ~PlaybackScope() { client->Stop(); }
  } playing{client.Get()};
  const auto epoch = std::chrono::system_clock::now().time_since_epoch();
  auto temporary = cue;
  temporary += L".tmp";
  {
    std::ofstream file(temporary);
    file << std::fixed << std::setprecision(6) << "{\"startedAtUnixSeconds\":"
         << std::chrono::duration<double>(epoch).count() << "}\n";
    file.close();
    if (!file) throw std::runtime_error("Failed to write playback cue");
  }
  std::filesystem::rename(temporary, cue);
  UINT32 padding = 0;
  do {
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
    check(client->GetCurrentPadding(&padding));
    if (submitted == frames && padding == 0) break;
    write(capacity - padding);
  } while (true);
}

void inspectVolume(IMMDevice* endpoint) {
  ComPtr<IAudioEndpointVolume> volume;
  check(endpoint->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, &volume));
  BOOL muted = FALSE;
  float master = 0;
  UINT count = 0;
  DWORD hardware = 0;
  check(volume->GetMute(&muted));
  check(volume->GetMasterVolumeLevelScalar(&master));
  check(volume->GetChannelCount(&count));
  check(volume->QueryHardwareSupport(&hardware));
  std::cout << "Endpoint muted=" << bool(muted) << " masterScalar=" << master << " hardwareSupport=" << hardware << '\n';
  for (UINT i = 0; i < count; ++i) {
    float channel = 0;
    check(volume->GetChannelVolumeLevelScalar(i, &channel));
    std::cout << "Endpoint channel " << i << " scalar=" << channel << '\n';
  }
  ComPtr<IAudioSessionManager2> manager;
  check(endpoint->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, &manager));
  ComPtr<IAudioSessionEnumerator> sessions;
  check(manager->GetSessionEnumerator(&sessions));
  int sessionCount = 0;
  check(sessions->GetCount(&sessionCount));
  for (int i = 0; i < sessionCount; ++i) {
    ComPtr<IAudioSessionControl> item;
    ComPtr<IAudioSessionControl2> control;
    ComPtr<ISimpleAudioVolume> session;
    if (FAILED(sessions->GetSession(i, &item)) || FAILED(item.As(&control)) || FAILED(item.As(&session))) continue;
    DWORD pid = 0;
    AudioSessionState state{};
    if (FAILED(control->GetProcessId(&pid)) || FAILED(item->GetState(&state)) ||
        FAILED(session->GetMute(&muted)) || FAILED(session->GetMasterVolume(&master))) continue;
    std::cout << "Session pid=" << pid << " state=" << state << " muted=" << bool(muted) << " volumeScalar=" << master << '\n';
  }
}
}

int wmain(int argc, wchar_t** argv) {
  const bool inspecting = argc == 3 && std::wstring(argv[1]) == L"--inspect" && *argv[2];
  if (argc != 5 && !inspecting) {
    std::wcerr << L"Usage: bandbuddy-wasapi-qa-capture <source name> <output name> <seconds> <capture directory>\n"
      L"       bandbuddy-wasapi-qa-capture <source name> pid:<worker pid> <seconds> <capture directory>\n"
      L"       bandbuddy-wasapi-qa-capture --play <source name> <reference.wav> <start cue.json>\n"
      L"       bandbuddy-wasapi-qa-capture --inspect <endpoint name>\n";
    return 2;
  }
  try {
    const bool playingReference = std::wstring(argv[1]) == L"--play";
    if (playingReference && !*argv[2]) throw std::runtime_error("Specify the source render endpoint");
    ComApartment com;
    ComPtr<IMMDeviceEnumerator> enumerator;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator)));
    ComPtr<IMMDeviceCollection> devices;
    check(enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &devices));
    if (inspecting) {
      inspectVolume(find(devices.Get(), argv[2]).Get());
      return 0;
    }
    if (playingReference) {
      const auto samples = readWav(argv[3]);
      play(find(devices.Get(), argv[2]).Get(), samples, argv[4]);
      return 0;
    }
    size_t parsed = 0;
    const std::wstring duration = argv[3];
    const auto seconds = std::stoul(duration, &parsed);
    if (parsed != duration.size() || seconds < 5 || seconds > 120 || !*argv[1] || !*argv[2])
      throw std::runtime_error("Specify two endpoint names and a duration between 5 and 120 seconds");
    const std::filesystem::path directory = argv[4];
    if (std::filesystem::exists(directory / "source.bbcap") || std::filesystem::exists(directory / "output.bbcap"))
      throw std::runtime_error("Use a new capture directory to preserve previous results");
    const auto source = find(devices.Get(), argv[1]);
    const std::wstring outputSelector = argv[2];
    const bool process = outputSelector.starts_with(L"pid:");
    ComPtr<IAudioClient> outputClient;
    if (process) {
      const auto pidString = outputSelector.substr(4);
      const auto pid = std::stoul(pidString, &parsed);
      if (parsed != pidString.size() || !pid) throw std::runtime_error("Invalid worker process ID");
      outputClient = processClient(pid);
      std::cout << "Matched process render stream PID " << pid << '\n';
    } else {
      const auto output = find(devices.Get(), outputSelector);
      if (endpointId(source.Get()) == endpointId(output.Get())) throw std::runtime_error("Use two different endpoints");
      outputClient = endpointClient(output.Get());
    }
    std::filesystem::create_directories(directory);
    Capture sourceCapture(endpointClient(source.Get()), directory / "source.bbcap");
    Capture outputCapture(std::move(outputClient), directory / "output.bbcap", process);
    sourceCapture.start();
    outputCapture.start();
    std::cout << "Recording both QPC-timestamped WASAPI loopbacks. Start the marked file now.\n" << std::flush;
    const auto end = std::chrono::steady_clock::now() + std::chrono::seconds(seconds);
    while (std::chrono::steady_clock::now() < end) {
      sourceCapture.drain();
      outputCapture.drain();
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    std::cout << sourceCapture.frames << " source frames and " << outputCapture.frames << " output frames\n";
    return sourceCapture.frames && outputCapture.frames ? 0 : 1;
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
