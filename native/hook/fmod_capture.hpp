#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <atomic>
#include <cstdint>
#include <string>

#include "audio_capture.hpp"

namespace nemc_cinema::hook {

struct FmodProbeInfo {
    bool        fmodLoaded      = false;
    bool        hookInstalled   = false;
    bool        systemCaptured  = false;
    uint64_t    systemPtr       = 0;
    uint32_t    version         = 0;
    std::string versionHex;
    int         outputType      = -1;
    std::string outputTypeName;
    int         sampleRate      = 0;
    int         speakerMode     = -1;
    int         numRawSpeakers  = 0;
    uint32_t    dspBufferLen    = 0;
    int         dspNumBuffers   = 0;
    uint64_t    updateCalls     = 0;
    uint32_t    updateThreadId  = 0;
    bool        recording       = false;
    bool        nrtActive       = false;
    uint64_t    nrtMixCalls     = 0;
    uint64_t    nrtSkippedCalls = 0;
    std::string lastError;
};

struct FmodCaptureConfig {
    std::string outputPath;
    bool        nrtLockstep = false;
    double      stepFps     = 60.0; // Initial lockstep FPS (dynamically updated by onVideoFrameStepped)
};

/**
 * Zero-SigScan FMOD 1.09.x exported-symbol Master DSP PCM Tap + Optional NOSOUND_NRT Lockstep Engine.
 *
 * Hooks fmod64.dll's exported `FMOD::System::update` (which also backs C `FMOD_System_Update`) via MinHook
 * to capture the live `FMOD::System*` instance without any hardcoded offsets or pattern scans.
 *
 * - Realtime mode (`nrtLockstep = false`): Attaches a read-only pass-through DSP to the Master ChannelGroup
 *   head (`FMOD_CHANNELCONTROL_DSP_HEAD = -1`), tapping post-fader float32 mix directly into a lock-free SPSC
 *   ring buffer flushed by a background WAV writer thread. Bypasses Windows Volume Mixer mute and guarantees
 *   zero system-audio bleed.
 *
 * - Framestep NRT mode (`nrtLockstep = true`): Hot-switches `FMOD::System::setOutput` to
 *   `FMOD_OUTPUTTYPE_NOSOUND_NRT`, then paces `System::update` calls strictly against rendered video frames
 *   credited via `onVideoFrameStepped(fps)` using a fractional-sample accumulator, restoring the original
 *   output driver (`WASAPI`, etc.) cleanly on stop.
 */
struct FmodCaptureImpl;

class FmodCapture {
public:
    static FmodCapture& instance();

    // Safe to call at hook init (hooks immediately if fmod64.dll is loaded, otherwise retry lazily on probe/start).
    bool installHooks();
    void removeHooks();

    // Query live FMOD runtime state (also lazily attaches hook if fmod64.dll was loaded after DLL_PROCESS_ATTACH).
    FmodProbeInfo probe();

    bool isSystemAvailable() const noexcept;

    bool isRecording() const noexcept {
        return mRecording.load(std::memory_order_acquire);
    }

    bool startCapture(const FmodCaptureConfig& cfg, std::string& outError);
    AudioCaptureSummary stopCapture();
    AudioCaptureStatus status() const;

    // Called from DxgiCapture on each stepped lockstep frame (right alongside VirtualClock::advanceStep(1)).
    void onVideoFrameStepped(double stepFps) noexcept;

private:
    FmodCapture();
    ~FmodCapture() = default;
    FmodCapture(const FmodCapture&) = delete;
    FmodCapture& operator=(const FmodCapture&) = delete;

    bool ensureHookInstalled();

    FmodCaptureImpl*    mImpl = nullptr;
    std::atomic<void*>  mSystemPtr{nullptr};
    std::atomic<bool>   mRecording{false};
};

} // namespace nemc_cinema::hook
