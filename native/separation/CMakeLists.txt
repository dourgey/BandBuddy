cmake_minimum_required(VERSION 3.23)
project(BandBuddySeparate LANGUAGES CXX)
if(NOT WIN32 OR NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "Use an x64 Windows MSVC toolchain")
endif()
add_executable(bandbuddy-separate main.cpp)
target_compile_features(bandbuddy-separate PRIVATE cxx_std_20)
target_compile_definitions(bandbuddy-separate PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
target_compile_options(bandbuddy-separate PRIVATE /utf-8 /W4 /permissive- /fp:precise /EHsc)
set_property(TARGET bandbuddy-separate PROPERTY MSVC_RUNTIME_LIBRARY MultiThreaded)
target_include_directories(bandbuddy-separate SYSTEM PRIVATE "${ORT_ROOT}/include")
target_link_libraries(bandbuddy-separate PRIVATE "${ORT_ROOT}/lib/onnxruntime.lib")

install(TARGETS bandbuddy-separate RUNTIME DESTINATION .)
install(FILES "${ORT_ROOT}/lib/onnxruntime.dll" "${ORT_ROOT}/lib/onnxruntime_providers_shared.dll"
              "${VC_REDIST_DIR}/msvcp140.dll" "${VC_REDIST_DIR}/msvcp140_1.dll"
              "${VC_REDIST_DIR}/vcruntime140.dll" "${VC_REDIST_DIR}/vcruntime140_1.dll"
        DESTINATION .)
foreach(notice LICENSE ThirdPartyNotices.txt Privacy.md)
  install(FILES "${ORT_ROOT}/${notice}" DESTINATION . RENAME "onnxruntime-${notice}")
endforeach()
