#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <atomic>
#include <cstdint>
#include <string>

namespace nemc_cinema::hook {

struct FfmpegConfig {
    std::string outputPath;
    std::string ffmpegPath;           // empty => "ffmpeg" from PATH
    std::string codec = "h264_nvenc"; // "hevc_nvenc" | "h264_nvenc" | "libx264"
    std::string pixelFormat = "bgra"; // "bgra" | "rgba"
    bool        vflip = false;        // true for OpenGL bottom-up rows
    bool        lockstep = false;     // true => libx264 uses medium preset; false => fast preset
    int         width = 0;
    int         height = 0;
    int         outputWidth = 0;      // 0 => keep native capture width
    int         outputHeight = 0;     // 0 => keep native capture height
    double      letterboxAspect = 0.0;// e.g. 2.39 for 2.39:1 cinema bars, 0 => off
    int         fps = 60;
    int         bitrateKbps = 0;      // 0 => CRF/CQ mode
    int         crf = 16;
    bool        fastStop = true;      // true => fragmented MP4 (instant finalize); false => +faststart (moov rewrite)
    bool        muxOnly = false;      // true => stdin carries Annex-B elementary stream; ffmpeg only remuxes (-c:v copy)
    std::string muxInputFormat;       // "hevc" | "h264" (muxOnly only)
};

struct FfmpegStopResult {
    bool        ok = false;
    std::string outputPath;
    std::string codecUsed;
    uint64_t    framesWritten = 0;
    uint64_t    bytes = 0;
    DWORD       exitCode = 0;
    std::string error;
    std::string ffmpegLogTail;
};

class FfmpegPipe {
public:
    FfmpegPipe() = default;
    ~FfmpegPipe();

    FfmpegPipe(const FfmpegPipe&) = delete;
    FfmpegPipe& operator=(const FfmpegPipe&) = delete;

    bool start(const FfmpegConfig& cfg, std::string& outError);
    bool writeFrame(const uint8_t* data, size_t byteSize, std::string& outError);
    // Mux-only mode: writes one compressed access unit (counts as one written frame).
    bool writePacket(const uint8_t* data, size_t byteSize, std::string& outError);
    // Force-closes stdin pipe / terminates stuck child so a blocked WriteFile unblocks before thread join.
    void abortForShutdown();
    FfmpegStopResult stop(DWORD waitTimeoutMs = 10000);

    bool        isRunning() const noexcept { return mRunning.load(std::memory_order_acquire); }
    uint64_t    framesWritten() const noexcept { return mFramesWritten.load(std::memory_order_acquire); }
    std::string activeCodec() const;
    std::string logTail() const;

private:
    bool launchProcess(const std::string& codec, std::string& outError);
    void closeProcessHandles();
    void stopLogThread();

    static DWORD WINAPI logReaderThreadProc(LPVOID param);
    void appendLog(const char* data, size_t len);

    FfmpegConfig          mConfig;
    std::string           mActiveCodec;
    bool                  mDidFallback = false;

    mutable SRWLOCK       mHandleLock = SRWLOCK_INIT;
    HANDLE                mProcess    = nullptr;
    HANDLE                mStdinWrite = nullptr;
    HANDLE                mLogRead    = nullptr;
    HANDLE                mLogThread  = nullptr;

    std::atomic<bool>     mRunning{false};
    std::atomic<uint64_t> mFramesWritten{0};

    mutable SRWLOCK       mLogLock = SRWLOCK_INIT;
    std::string           mLogBuffer;
};

} // namespace nemc_cinema::hook
