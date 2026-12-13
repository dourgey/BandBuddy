cmake_minimum_required(VERSION 3.24)
project(bandbuddy_audio_host VERSION 2.0.1 LANGUAGES C CXX)

if(APPLE)
  enable_language(OBJCXX)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(RTAUDIO_BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(RTAUDIO_BUILD_PYTHON OFF CACHE BOOL "" FORCE)

if(WIN32)
  set(RTAUDIO_API_ASIO ON CACHE BOOL "" FORCE)
  # RtAudio 6.0.1 only implements WASAPI shared mode (its HOG_DEVICE path is
  # still a TODO), so WASAPI is supplied by the Windows-only PortAudio adapter.
  set(RTAUDIO_API_WASAPI OFF CACHE BOOL "" FORCE)
  set(RTAUDIO_API_DS OFF CACHE BOOL "" FORCE)
  set(PA_BUILD_STATIC ON CACHE BOOL "" FORCE)
  set(PA_BUILD_SHARED OFF CACHE BOOL "" FORCE)
  set(PA_DISABLE_INSTALL ON CACHE BOOL "" FORCE)
  set(PA_BUILD_TESTS OFF CACHE BOOL "" FORCE)
  set(PA_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
  set(PA_USE_ASIO OFF CACHE BOOL "" FORCE)
  set(PA_USE_DS OFF CACHE BOOL "" FORCE)
  set(PA_USE_WMME OFF CACHE BOOL "" FORCE)
  set(PA_USE_WDMKS OFF CACHE BOOL "" FORCE)
  set(PA_USE_WASAPI ON CACHE BOOL "" FORCE)
elseif(APPLE)
  set(RTAUDIO_API_CORE ON CACHE BOOL "" FORCE)
endif()

include(FetchContent)
set(BANDBUDDY_GITHUB_PROXY "" CACHE STRING "Optional URL prefix for GitHub downloads")
function(bandbuddy_github_urls output url)
  set(urls)
  if(BANDBUDDY_GITHUB_PROXY)
    string(REGEX REPLACE "/+$" "" proxy "${BANDBUDDY_GITHUB_PROXY}")
    list(APPEND urls "${proxy}/${url}")
  endif()
  list(APPEND urls "${url}")
  set(${output} ${urls} PARENT_SCOPE)
endfunction()
bandbuddy_github_urls(RTAUDIO_URLS "https://github.com/thestk/rtaudio/archive/refs/tags/6.0.1.tar.gz")
bandbuddy_github_urls(NLOHMANN_JSON_URLS "https://github.com/nlohmann/json/releases/download/v3.11.3/json.tar.xz")
bandbuddy_github_urls(PORTAUDIO_URLS "https://github.com/PortAudio/portaudio/archive/refs/tags/v19.7.0.tar.gz")
bandbuddy_github_urls(SIGNALSMITH_LINEAR_URLS "https://github.com/Signalsmith-Audio/linear/archive/refs/tags/0.3.1.tar.gz")
bandbuddy_github_urls(SIGNALSMITH_STRETCH_URLS "https://github.com/Signalsmith-Audio/signalsmith-stretch/archive/57b93f4e9206a089a45387eaa39bdc9f310d3308.tar.gz")
FetchContent_Declare(
  rtaudio
  URL ${RTAUDIO_URLS}
  URL_HASH SHA256=7206c8b6cee43b474f43d64988fefaadfdcfc4264ed38d8de5f5d0e6ddb0a123
)
FetchContent_Declare(
  nlohmann_json
  URL ${NLOHMANN_JSON_URLS}
  URL_HASH SHA256=d6c65aca6b1ed68e7a182f4757257b107ae403032760ed6ef121c9d55e81757d
)
FetchContent_Declare(
  signalsmith_linear
  URL ${SIGNALSMITH_LINEAR_URLS}
  URL_HASH SHA256=b294471f1306baa4d968b230a8836924680e9ca068a667f4659259d66edbe9bc
)
FetchContent_Declare(
  signalsmith_stretch
  URL ${SIGNALSMITH_STRETCH_URLS}
  URL_HASH SHA256=ad02e24334438b203e81d44f6c9906f3c6773e90a4ea923bb3e73d15697187d6
)
FetchContent_MakeAvailable(signalsmith_linear signalsmith_stretch)
if(WIN32)
  FetchContent_Declare(
    portaudio
    URL ${PORTAUDIO_URLS}
    URL_HASH SHA256=5af29ba58bbdbb7bbcefaaecc77ec8fc413f0db6f4c4e286c40c3e1b83174fa0
  )
  FetchContent_MakeAvailable(rtaudio nlohmann_json portaudio)
  target_compile_definitions(portaudio_static PRIVATE PA_WASAPI_MAX_CONST_DEVICE_COUNT=64)
else()
  FetchContent_MakeAvailable(rtaudio nlohmann_json)
endif()

if(WIN32)
  include(cmake/asio-current-rate.cmake)
endif()

if(APPLE)
  # RtAudio's CoreAudio backend otherwise converts device names using the
  # system encoding, which is not necessarily UTF-8 as required by JSON.
  target_compile_definitions(rtaudio PRIVATE UNICODE _UNICODE)
endif()

add_subdirectory(../effects effects)
add_subdirectory(../plugin-host plugin-host)
option(BANDBUDDY_AUDIO_CORE_TESTS "Build native audio invariants and IPC probe" OFF)
if(BANDBUDDY_AUDIO_CORE_TESTS)
  if(WIN32)
    add_executable(bandbuddy-wasapi-qa-capture tests/wasapi-qa-capture.cpp)
    target_compile_definitions(bandbuddy-wasapi-qa-capture PRIVATE NOMINMAX)
    target_link_libraries(bandbuddy-wasapi-qa-capture PRIVATE mmdevapi ole32 uuid)
  endif()
  add_executable(bandbuddy-realtime-fader-test tests/realtime-fader-response.cpp)
  target_compile_definitions(bandbuddy-realtime-fader-test PRIVATE NOMINMAX)
  target_link_libraries(bandbuddy-realtime-fader-test PRIVATE nlohmann_json::nlohmann_json)
  add_executable(bandbuddy-audio-core-tests tests/audio-core.cpp)
  target_compile_features(bandbuddy-audio-core-tests PRIVATE cxx_std_20)
  target_compile_definitions(bandbuddy-audio-core-tests PRIVATE NOMINMAX)
  target_link_libraries(bandbuddy-audio-core-tests PRIVATE bandbuddy_effects nlohmann_json::nlohmann_json signalsmith-stretch)
  if(WIN32)
    target_link_libraries(bandbuddy-audio-core-tests PRIVATE avrt)
  endif()
endif()
add_executable(bandbuddy-audio-host src/main.cpp)
add_library(bandbuddy-realtime-audio SHARED src/realtime-audio.cpp)
target_link_libraries(bandbuddy-realtime-audio PRIVATE nlohmann_json::nlohmann_json)
target_compile_definitions(bandbuddy-realtime-audio PRIVATE NOMINMAX)
if(WIN32)
  target_link_libraries(bandbuddy-realtime-audio PRIVATE ole32 uuid avrt winmm)
elseif(APPLE)
  enable_language(OBJCXX)
  target_sources(bandbuddy-realtime-audio PRIVATE src/realtime-audio-mac.mm)
  target_compile_options(bandbuddy-realtime-audio PRIVATE $<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>)
  target_link_libraries(bandbuddy-realtime-audio PRIVATE "-framework CoreAudio" "-framework Foundation")
endif()
install(TARGETS bandbuddy-realtime-audio
  RUNTIME DESTINATION . COMPONENT BandBuddyAudioHost
  LIBRARY DESTINATION . COMPONENT BandBuddyAudioHost)
target_link_libraries(bandbuddy-audio-host PRIVATE bandbuddy_effects)
target_link_libraries(bandbuddy-audio-host PRIVATE rtaudio nlohmann_json::nlohmann_json signalsmith-stretch)
target_compile_definitions(bandbuddy-audio-host PRIVATE NOMINMAX _CRT_SECURE_NO_WARNINGS)

if(WIN32)
  target_link_libraries(bandbuddy-audio-host PRIVATE portaudio_static avrt)
  target_compile_definitions(bandbuddy-audio-host PRIVATE BANDBUDDY_PORTAUDIO_WASAPI PA_WASAPI_MAX_CONST_DEVICE_COUNT=64)
endif()

if(MSVC)
  target_compile_options(bandbuddy-audio-host PRIVATE /W4 /permissive- /EHsc /utf-8)
else()
  target_compile_options(bandbuddy-audio-host PRIVATE -Wall -Wextra -Wpedantic)
endif()

install(
  TARGETS bandbuddy-audio-host
  RUNTIME DESTINATION .
  COMPONENT BandBuddyAudioHost
)
