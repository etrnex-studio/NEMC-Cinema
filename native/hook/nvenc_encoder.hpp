#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11_4.h>
#include <dxgi1_2.h>

#include <atomic>
#include <cstdint>
#include <deque>
#include <string>

#include "ffmpeg_pipe.hpp"

// Forward declaration (full definition lives in third_party/nvenc/nvEncodeAPI.h, included only by nvenc_encoder.cpp).
struct _NV_ENCODE_API_FUNCTION_LIST;

namespace nemc_cinema::hook {

struct NvencEncoderConfig {
    LUID        adapterLuid{};
    bool        hasAdapterLuid  = false;
    int         inWidth         = 0;
    int         inHeight        = 0;
    DXGI_FORMAT inFormat        = DXGI_FORMAT_B8G8R8A8_UNORM; // UNORM: B8G8R8A8 / R8G8B8A8 / R10G10B10A2
    int         outWidth        = 0;                          // even
    int         outHeight       = 0;                          // even
    double      letterboxAspect = 0.0;                        // e.g. 2.39, 0 => off
    int         fps             = 60;
    std::string codec           = "hevc_nvenc";               // "hevc_nvenc" | "h264_nvenc"
    int         crf             = 16;
    int         bitrateKbps     = 0;                          // 0 => VBR constant-quality (CQ=crf)
    std::string ffmpegPath;
    std::string outputPath;
    bool        fastStop        = true;
};

// In-process VRAM zero-copy encoder: VideoProcessor (scale/letterbox/BT.709 NV12) -> NVENC -> FFmpeg mux.
// Creates a private D3D11 device on the exact game adapter LUID (NVIDIA only).
class NvencEncoder {
public:
    static constexpr int kInputSlots = 6;

    NvencEncoder() = default;
    ~NvencEncoder();

    NvencEncoder(const NvencEncoder&) = delete;
    NvencEncoder& operator=(const NvencEncoder&) = delete;

    // Lightweight probe: nvEncodeAPI64.dll present and API >= 11.1 (does not keep the DLL loaded).
    static bool probeAvailable(std::string& outReason);

    // Creates private device, video processor, NVENC session and FFmpeg mux process + worker thread.
    bool initialize(const NvencEncoderConfig& cfg, std::string& outError);

    // Attach inputs after initialize(): either shared NT handles + fence (D3D12/D3D11/GL interop)
    // or local encoder-owned textures.
    bool attachSharedInputs(const HANDLE* textureHandles, int count, HANDLE fenceHandle, std::string& outError);
    bool createLocalInputs(std::string& outError);

    ID3D11Device*    device() const noexcept { return mDevice; }
    ID3D11Texture2D* inputTexture(int slot) const noexcept;
    LUID             adapterLuid() const noexcept { return mChosenLuid; }

    // Producer API (render thread). acquireSlot() blocks up to timeoutMs for a free input slot.
    int  acquireSlot(DWORD timeoutMs);
    void submitSlot(int slot, uint64_t fenceValue, uint64_t copies);
    void cancelSlot(int slot);

    // Drains all submitted frames, flushes EOS, finalizes the MP4 and tears everything down.
    // releaseDevice=false intentionally leaks the private device (used if GL interop could not be unregistered).
    FfmpegStopResult finish(DWORD timeoutMs, bool releaseDevice = true);

    bool        failed() const noexcept { return mFailed.load(std::memory_order_acquire); }
    std::string lastError() const;
    std::string codec() const { return mCfg.codec; }
    uint64_t    framesEncoded() const noexcept { return mFramesEncoded.load(std::memory_order_acquire); }
    uint64_t    framesWritten() const noexcept { return mMux.framesWritten(); }
    uint64_t    framesDropped() const noexcept { return mFramesDropped.load(std::memory_order_acquire); }
    double      avgEncodeMs() const noexcept;

private:
    bool createDevice(std::string& outError);
    bool createVideoProcessor(std::string& outError);
    bool openNvenc(std::string& outError);
    bool createInputViews(std::string& outError);
    void computeRects(RECT& outSrc, RECT& outDst) const;

    static DWORD WINAPI workerThreadProc(LPVOID param);
    void workerLoop();
    bool processItem(int slot, uint64_t fenceValue, uint64_t copies);
    bool encodeOne(bool forceIdr);
    void setError(const std::string& err);
    void releaseAll(bool releaseDevice);

    struct WorkItem {
        int      slot       = -1;
        uint64_t fenceValue = 0;
        uint64_t copies     = 0;
    };

    NvencEncoderConfig mCfg;
    LUID               mChosenLuid{};

    // Private D3D11 device + video processor
    HMODULE                         mD3d11Mod      = nullptr;
    HMODULE                         mDxgiMod       = nullptr;
    ID3D11Device*                   mDevice        = nullptr;
    ID3D11DeviceContext*            mCtx           = nullptr;
    ID3D11DeviceContext4*           mCtx4          = nullptr;
    ID3D11VideoDevice*              mVideoDevice   = nullptr;
    ID3D11VideoContext*             mVideoCtx      = nullptr;
    ID3D11VideoProcessorEnumerator* mVpEnum        = nullptr;
    ID3D11VideoProcessor*           mVp            = nullptr;
    ID3D11Texture2D*                mNv12          = nullptr;
    ID3D11VideoProcessorOutputView* mNv12View      = nullptr;
    ID3D11Texture2D*                mInputs[kInputSlots]{};
    ID3D11VideoProcessorInputView*  mInputViews[kInputSlots]{};
    int                             mInputCount    = 0;
    ID3D11Fence*                    mFence         = nullptr;

    // NVENC session
    HMODULE                     mNvencMod      = nullptr;
    ::_NV_ENCODE_API_FUNCTION_LIST* mFn = nullptr; // heap-allocated (large struct)
    void*                       mEncoder       = nullptr;
    void*                       mRegisteredNv12 = nullptr;
    void*                       mBitstream     = nullptr;
    uint32_t                    mFrameIdx      = 0;

    FfmpegPipe mMux;

    // Producer/worker queue
    CRITICAL_SECTION      mCs{};
    bool                  mCsInit       = false;
    HANDLE                mWorkEvent    = nullptr;
    HANDLE                mSlotEvent    = nullptr;
    HANDLE                mIdleEvent    = nullptr;
    HANDLE                mThread       = nullptr;
    std::deque<int>       mFreeSlots;
    std::deque<WorkItem>  mQueue;
    bool                  mBusy         = false;
    std::atomic<bool>     mStopping{false};
    std::atomic<bool>     mFailed{false};
    std::atomic<uint64_t> mFramesEncoded{0};
    std::atomic<uint64_t> mFramesDropped{0};
    std::atomic<uint64_t> mEncodeUsSum{0};
    std::atomic<uint64_t> mEncodeCount{0};
    bool                  mFinished     = false;

    mutable SRWLOCK mErrLock = SRWLOCK_INIT;
    std::string     mLastError;
};

} // namespace nemc_cinema::hook
