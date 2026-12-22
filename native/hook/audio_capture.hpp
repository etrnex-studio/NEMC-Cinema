#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <atomic>
#include <cstdint>
#include <memory>
#include <string>

namespace nemc_cinema::hook {

struct AudioCaptureConfig {
    std::string outputPath;
    int         sampleRate    = 48000;
    int         channels      = 2;
    int         bitsPerSample = 16;
    bool        processOnly   = true; // Win10 20348+ process-specific loopback (isolates Minecraft PID)
};

struct AudioCaptureStatus {
    bool        recording     = false;
    std::string captureMode   = "idle"; // "idle" | "process_loopback" | "system_loopback"
    std::string outputPath;
    int         sampleRate    = 48000;
    int         channels      = 2;
    int         bitsPerSample = 16;
    uint64_t    framesWritten = 0;
    uint64_t    bytesWritten  = 0;
    double      durationSec   = 0.0;
    double      peakDb        = -96.0;
    double      rmsDb         = -96.0;
    std::string lastError;
};

struct AudioCaptureSummary {
    bool        ok            = false;
    std::string captureMode;
    std::string outputPath;
    int         sampleRate    = 48000;
    int         channels      = 2;
    int         bitsPerSample = 16;
    uint64_t    framesWritten = 0;
    uint64_t    bytesWritten  = 0;
    double      durationSec   = 0.0;
    double      peakDb        = -96.0;
    double      rmsDb         = -96.0;
    std::string error;
};

/**
 * Zero-hard-dependency Win32 WASAPI Process-Specific Loopback recorder.
 * Captures ONLY the current Minecraft process tree's audio (Win10 20348+/Win11)
 * with graceful fallback to default render-endpoint loopback on older Windows,
 * streaming 48kHz 16-bit Stereo lossless PCM directly to a RIFF WAV file without
 * ever blocking the D3D12/D3D11/OpenGL render thread.
 */
class AudioCapture {
public:
    static AudioCapture& instance();

    bool startCapture(const AudioCaptureConfig& cfg, std::string& outError);
    AudioCaptureSummary stopCapture();
    AudioCaptureStatus status() const;

private:
    struct Session;

    AudioCapture();
    ~AudioCapture() = default;
    AudioCapture(const AudioCapture&) = delete;
    AudioCapture& operator=(const AudioCapture&) = delete;

    static DWORD WINAPI captureThreadProc(LPVOID param);
    static void captureLoop(const std::shared_ptr<Session>& session);
    static AudioCaptureStatus snapshotFromSession(const std::shared_ptr<Session>& s);

    mutable CRITICAL_SECTION  mLock{};
    HANDLE                    mThread = nullptr;
    std::shared_ptr<Session>  mActiveSession;
    AudioCaptureStatus        mLastSnapshot{};
};

} // namespace nemc_cinema::hook
