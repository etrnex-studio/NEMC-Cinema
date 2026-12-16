#pragma once

// Minimal NVENC ABI shim wrapping vendored MIT nvEncodeAPI.h (API 11.1, driver >= 471.41).
// nvEncodeAPI64.dll is always loaded dynamically so nemc_cinema_hook.dll keeps zero static GPU imports.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include "../third_party/nvenc/nvEncodeAPI.h"

namespace nemc_cinema::hook::nvenc {

// NvEncodeAPIGetMaxSupportedVersion() reports (major << 4) | minor.
constexpr uint32_t kTargetPackedVersion =
    (static_cast<uint32_t>(NVENCAPI_MAJOR_VERSION) << 4) | static_cast<uint32_t>(NVENCAPI_MINOR_VERSION);

using PfnCreateInstance         = NVENCSTATUS(NVENCAPI*)(NV_ENCODE_API_FUNCTION_LIST*);
using PfnGetMaxSupportedVersion = NVENCSTATUS(NVENCAPI*)(uint32_t*);

inline const wchar_t* dllName() noexcept { return L"nvEncodeAPI64.dll"; }

} // namespace nemc_cinema::hook::nvenc
