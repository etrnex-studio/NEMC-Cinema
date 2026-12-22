cmake_minimum_required(VERSION 3.24)

project(nemc_cinema_native VERSION 0.4.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(MSVC)
    # Static CRT so both DLLs have zero external MSVC runtime dependencies.
    set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
    add_compile_options(/utf-8 /W4 /wd4100 /wd4201)
endif()

set(MCDK_PLUGIN_SDK_DIR "D:/MCDevTool/sdk/plugin-sdk" CACHE PATH "Path to MCDevTool plugin-sdk")
set(MINHOOK_DIR "D:/cppprojects/minhook" CACHE PATH "Path to MinHook source")
set(NEMC_STAGE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/win-x64")

if(NOT EXISTS "${MCDK_PLUGIN_SDK_DIR}/CMakeLists.txt")
    message(FATAL_ERROR "MCDevTool plugin-sdk not found at ${MCDK_PLUGIN_SDK_DIR}")
endif()
if(NOT EXISTS "${MINHOOK_DIR}/include/MinHook.h")
    message(FATAL_ERROR "MinHook source not found at ${MINHOOK_DIR}")
endif()

# 1. MCDevTool C99 ABI v1 Plugin SDK
set(MCDK_PLUGIN_SDK_BUILD_CHECKS OFF CACHE BOOL "" FORCE)
set(MCDK_PLUGIN_SDK_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
add_subdirectory("${MCDK_PLUGIN_SDK_DIR}" "${CMAKE_BINARY_DIR}/mcdk-plugin-sdk" EXCLUDE_FROM_ALL)
list(APPEND CMAKE_MODULE_PATH "${MCDK_PLUGIN_SDK_DIR}/cmake")
include(McdkAddPlugin)

# 2. MinHook (compiled directly as static library for zero extra runtime DLLs)
add_library(minhook_static STATIC
    "${MINHOOK_DIR}/src/buffer.c"
    "${MINHOOK_DIR}/src/hook.c"
    "${MINHOOK_DIR}/src/trampoline.c"
    "${MINHOOK_DIR}/src/hde/hde64.c"
)
target_include_directories(minhook_static
    PUBLIC  "${MINHOOK_DIR}/include"
    PRIVATE "${MINHOOK_DIR}/src" "${MINHOOK_DIR}/src/hde"
)
if(MSVC)
    target_compile_options(minhook_static PRIVATE /W0)
endif()

# 3. nemc_cinema_mcdk.dll (MCDK Host Plugin)
mcdk_add_plugin(nemc_cinema_mcdk
    ID               etrnex.nemc-cinema
    VERSION          0.4.0
    SOURCES
        mcdk_plugin/main.cpp
        mcdk_plugin/injector.cpp
    OUTPUT_DIRECTORY "${NEMC_STAGE_DIR}"
)
target_include_directories(nemc_cinema_mcdk PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
set_target_properties(nemc_cinema_mcdk PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY_RELEASE        "${NEMC_STAGE_DIR}"
    LIBRARY_OUTPUT_DIRECTORY_RELEASE        "${NEMC_STAGE_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${NEMC_STAGE_DIR}"
    LIBRARY_OUTPUT_DIRECTORY_RELWITHDEBINFO "${NEMC_STAGE_DIR}"
    ARCHIVE_OUTPUT_DIRECTORY                "${CMAKE_BINARY_DIR}/lib"
    ARCHIVE_OUTPUT_DIRECTORY_RELEASE        "${CMAKE_BINARY_DIR}/lib"
    PDB_OUTPUT_DIRECTORY                    "${CMAKE_BINARY_DIR}/pdb"
    PDB_OUTPUT_DIRECTORY_RELEASE            "${CMAKE_BINARY_DIR}/pdb"
)

# 4. nemc_cinema_hook.dll (In-Game OpenGL/DXGI Capture + Win32 Monotonic Virtual Clock Hook + NVENC zero-copy)
# Dynamically resolves opengl32.dll / d3d11.dll / d3d12.dll / dxgi.dll / nvEncodeAPI64.dll at runtime so the DLL keeps
# zero static GPU imports (OpenGL games never pull in d3d11.dll unless zero-copy NVENC is explicitly requested).
add_library(nemc_cinema_hook SHARED
    hook/dllmain.cpp
    hook/virtual_clock.cpp
    hook/ffmpeg_pipe.cpp
    hook/nvenc_encoder.cpp
    hook/audio_capture.cpp
    hook/fmod_capture.cpp
    hook/dxgi_capture.cpp
    hook/pipe_server.cpp
)
target_include_directories(nemc_cinema_hook PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(nemc_cinema_hook PRIVATE
    minhook_static
    user32
    gdi32
    kernel32
)
set_target_properties(nemc_cinema_hook PROPERTIES
    PREFIX                                  ""
    RUNTIME_OUTPUT_DIRECTORY                "${NEMC_STAGE_DIR}"
    LIBRARY_OUTPUT_DIRECTORY                "${NEMC_STAGE_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE        "${NEMC_STAGE_DIR}"
    LIBRARY_OUTPUT_DIRECTORY_RELEASE        "${NEMC_STAGE_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${NEMC_STAGE_DIR}"
    LIBRARY_OUTPUT_DIRECTORY_RELWITHDEBINFO "${NEMC_STAGE_DIR}"
    ARCHIVE_OUTPUT_DIRECTORY                "${CMAKE_BINARY_DIR}/lib"
    ARCHIVE_OUTPUT_DIRECTORY_RELEASE        "${CMAKE_BINARY_DIR}/lib"
    PDB_OUTPUT_DIRECTORY                    "${CMAKE_BINARY_DIR}/pdb"
    PDB_OUTPUT_DIRECTORY_RELEASE            "${CMAKE_BINARY_DIR}/pdb"
)

# 5. Standalone OpenGL & D3D11 + Virtual Clock + FFmpeg Smoke Tests (not staged into win-x64)
add_executable(nemc_cinema_smoke_test
    tests/smoke_test.cpp
)
target_include_directories(nemc_cinema_smoke_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(nemc_cinema_smoke_test PRIVATE
    d3d11
    dxgi
    user32
    kernel32
)
set_target_properties(nemc_cinema_smoke_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY         "${CMAKE_BINARY_DIR}/tests"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/tests"
)
add_dependencies(nemc_cinema_smoke_test nemc_cinema_hook nemc_cinema_mcdk)

add_executable(nemc_cinema_opengl_test
    tests/opengl_test.cpp
)
target_include_directories(nemc_cinema_opengl_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(nemc_cinema_opengl_test PRIVATE
    opengl32
    user32
    gdi32
    kernel32
)
set_target_properties(nemc_cinema_opengl_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY         "${CMAKE_BINARY_DIR}/tests"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/tests"
)
add_dependencies(nemc_cinema_opengl_test nemc_cinema_hook nemc_cinema_mcdk)

add_executable(nemc_cinema_d3d12_test
    tests/d3d12_test.cpp
)
target_include_directories(nemc_cinema_d3d12_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(nemc_cinema_d3d12_test PRIVATE
    d3d12
    dxgi
    user32
    kernel32
)
set_target_properties(nemc_cinema_d3d12_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY         "${CMAKE_BINARY_DIR}/tests"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/tests"
)
add_dependencies(nemc_cinema_d3d12_test nemc_cinema_hook nemc_cinema_mcdk)
