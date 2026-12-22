#pragma once

#include <cstdint>
#include <string>

namespace nemc_cinema::proto {

inline constexpr const char* kPluginId      = "etrnex.nemc-cinema";
inline constexpr const char* kPluginVersion = "0.4.0";

inline constexpr const wchar_t* kHookDllName = L"nemc_cinema_hook.dll";

inline constexpr const char* kToolStatus             = "cinema_status";
inline constexpr const char* kToolStartCapture       = "cinema_start_capture";
inline constexpr const char* kToolStopCapture        = "cinema_stop_capture";
inline constexpr const char* kToolSetTimeScale       = "cinema_set_time_scale";
inline constexpr const char* kToolFrameStepMode      = "cinema_framestep_mode";
inline constexpr const char* kToolStepFrame          = "cinema_step_frame";
inline constexpr const char* kToolSetCaptureBackend  = "cinema_set_capture_backend";
inline constexpr const char* kToolFocusWindow        = "cinema_focus_window";
inline constexpr const char* kToolGrabThumbnail      = "cinema_grab_thumbnail";
inline constexpr const char* kToolStartAudioCapture  = "cinema_start_audio_capture";
inline constexpr const char* kToolStopAudioCapture   = "cinema_stop_audio_capture";
inline constexpr const char* kToolAudioStatus        = "cinema_audio_status";
inline constexpr const char* kToolFmodProbe          = "cinema_fmod_probe";

inline constexpr double kMinTimeScale = 0.05;
inline constexpr double kMaxTimeScale = 4.0;
inline constexpr int    kDefaultFps   = 60;
inline constexpr int    kDefaultCrf   = 16;

inline std::wstring makePipeNameW(uint32_t pid) {
    return L"\\\\.\\pipe\\nemc_cinema_" + std::to_wstring(pid);
}

inline std::string makePipeNameA(uint32_t pid) {
    return "\\\\.\\pipe\\nemc_cinema_" + std::to_string(pid);
}

} // namespace nemc_cinema::proto
