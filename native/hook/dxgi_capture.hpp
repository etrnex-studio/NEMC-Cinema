#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <d3d12.h>
#include <dxgi1_4.h>

#include <atomic>
#include <cstdint>
#include <deque>
#include <memory>
#include <string>
#include <vector>

#include "ffmpeg_pipe.hpp"
#include "nvenc_encoder.hpp"

namespace nemc_cinema::hook {

struct StartCaptureRequest {
    std::string outputPath;
    int         fps          = 60;
    std::string codec        = "h264_nvenc";
    int         bitrateKbps  = 0;
    int         crf          = 16;
    std::string ffmpegPath;
    bool        hasTimeScale = false;
    double      timeScale    = 1.0;
    bool        hasFrameStep = false;
    bool        frameStep    = false;
    bool        zeroDrop     = true; // wait (~2 frame-times) for a free queue slot before dropping
    int         outputWidth     = 0;    // 0 => native capture width
    int         outputHeight    = 0;    // 0 => native capture height
    double      letterboxAspect = 0.0;  // e.g. 2.39 for 2.39:1 cinema bars, 0 => off
    std::string captureBackend;         // optional: "auto" | "d3d12" | "d3d11" | "opengl"
    uint64_t    maxFrames       = 0;    // 0 => unlimited; >0 => exact auto-stop at maxFrames
    double      watchdogMs      = 0.0;  // 0 => default (1500ms during active lockstep capture)
    std::string capturePipeline = "pipe"; // "pipe" | "nvenc_zerocopy" | "auto"
    bool        fastStop        = true;   // fragmented MP4 (instant finalize) vs +faststart
};

struct CaptureTelemetry {
    double avgFrameGapMs     = 0.0; // real time between consecutive recorded swaps
    double avgPresentMs      = 0.0; // time spent inside the original Present/SwapBuffers
    double avgReadbackWaitMs = 0.0; // pipe: GPU->CPU fence/Map wait; zero-copy: render-thread input-slot wait
    double avgEncodeWaitMs   = 0.0; // pipe: CPU ring backpressure wait; zero-copy: VP blit + NVENC encode per frame
};

struct StopCaptureResult {
    bool        ok               = false;
    std::string outputPath;
    std::string codecUsed;
    uint64_t    framesWritten    = 0;
    uint64_t    framesCaptured   = 0;
    uint64_t    framesDropped    = 0;
    uint64_t    watchdogTriggers = 0;
    bool        maxFramesReached = false;
    double      durationSec      = 0.0;
    uint64_t    bytes            = 0;
    std::string error;
    std::string activePipeline   = "pipe";
    std::string fallbackReason;
    bool        fastStop         = true;
    CaptureTelemetry telemetry;
};

struct CaptureStatus {
    uint32_t    pid              = 0;
    std::string backend          = "unknown"; // "opengl" | "d3d11" | "d3d12" | "unknown"
    std::string preferredBackend = "auto";    // "auto" | "d3d12" | "d3d11" | "opengl"
    bool        openglAvailable  = false;
    bool        d3d11Available   = false;
    bool        d3d12Available   = false;
    std::string pixelFormat      = "unknown"; // "bgra" | "rgba" | "unknown"
    int         width            = 0;
    int         height         = 0;
    int         outputWidth    = 0;
    int         outputHeight   = 0;
    bool        recording      = false;
    uint64_t    framesCaptured = 0;
    uint64_t    framesWritten  = 0;
    uint64_t    framesDropped  = 0;
    double      elapsedSec     = 0.0;
    double      timeScale      = 1.0;
    bool        frameStepMode  = false;
    uint64_t    steppedFrames  = 0;
    double      watchdogMs       = 500.0;
    uint64_t    watchdogTriggers = 0;
    uint64_t    maxFrames        = 0;
    bool        maxFramesReached = false;
    std::string codec;
    std::string outputPath;
    std::string lastError;
    bool        hooksInstalled = false;
    bool        zeroDrop       = true;
    int         queueSlots     = 0;
    double      letterboxAspect = 0.0;
    std::string capturePipeline   = "pipe"; // requested
    std::string activePipeline    = "pipe"; // effective
    bool        zeroCopyAvailable = false;
    std::string fallbackReason;
    bool        fastStop          = true;
    CaptureTelemetry telemetry;
};

class DxgiCapture {
public:
    static DxgiCapture& instance();

    // Must be called after MH_Initialize().
    bool installHooks();
    void removeHooks();

    bool startCapture(const StartCaptureRequest& req, std::string& outError);
    StopCaptureResult stopCapture();

    // Optional manual wait for `count` lockstep frames (lockstep mode advances automatically per swap).
    bool stepFrames(int count, uint64_t& outSteppedFrames, uint64_t& outFramesCaptured, std::string& outError);

    void        setFrameStepMode(bool enabled, double fps, double watchdogMs = 0.0);
    double      setTimeScale(double scale);
    bool        setCaptureBackend(const std::string& backend, std::string& outEffectivePreferred, std::string& outError);
    bool        focusGameWindow(std::string& outError);
    bool        grabThumbnail(int maxWidth, int maxHeight, std::string& outDataUrl, int& outW, int& outH,
                              std::string& outError);

    CaptureStatus status() const;

private:
    DxgiCapture() = default;

    // DXGI hooks
    static HRESULT STDMETHODCALLTYPE hookedPresent(IDXGISwapChain* sc, UINT syncInterval, UINT flags);
    static HRESULT STDMETHODCALLTYPE hookedPresentAlt(IDXGISwapChain* sc, UINT syncInterval, UINT flags);
    static HRESULT STDMETHODCALLTYPE hookedPresent1(IDXGISwapChain1* sc, UINT syncInterval, UINT presentFlags,
                                                    const DXGI_PRESENT_PARAMETERS* params);
    static HRESULT STDMETHODCALLTYPE hookedPresent1Alt(IDXGISwapChain1* sc, UINT syncInterval, UINT presentFlags,
                                                       const DXGI_PRESENT_PARAMETERS* params);
    static HRESULT STDMETHODCALLTYPE hookedResizeBuffers(IDXGISwapChain* sc, UINT bufferCount, UINT width, UINT height,
                                                         DXGI_FORMAT newFormat, UINT swapChainFlags);
    static HRESULT STDMETHODCALLTYPE hookedResizeBuffersAlt(IDXGISwapChain* sc, UINT bufferCount, UINT width,
                                                            UINT height, DXGI_FORMAT newFormat, UINT swapChainFlags);
    static HRESULT STDMETHODCALLTYPE hookedResizeBuffers1(IDXGISwapChain3* sc, UINT bufferCount, UINT width,
                                                          UINT height, DXGI_FORMAT format, UINT swapChainFlags,
                                                          const UINT* creationNodeMask, IUnknown* const* presentQueue);
    static void STDMETHODCALLTYPE hookedExecuteCommandLists(ID3D12CommandQueue* queue, UINT numCommandLists,
                                                            ID3D12CommandList* const* ppCommandLists);

    // OpenGL / GDI swap hooks
    static BOOL WINAPI hookedWglSwapBuffers(HDC hdc);
    static BOOL WINAPI hookedGdiSwapBuffers(HDC hdc);

    bool installOpenGlHooks();
    bool installDxgiHooks(bool allowLoadLibrary);
    bool installD3d12Hooks(bool allowLoadLibrary);
    void ensureLazyBackendHooks();
    void resolveEffectiveBackendLocked(std::string& outBackend, int& outW, int& outH,
                                       DXGI_FORMAT& outFmt, std::string& outPixFmt) const;

    void onPresent(IDXGISwapChain* sc);
    void onResizeBuffersBefore(IDXGISwapChain* sc);
    void onResizeBuffersAfter(IDXGISwapChain* sc);
    void onOpenGlSwap(HDC hdc);

    struct PresentOverride {
        bool bypassVsync  = false; // lockstep capture: force syncInterval=0
        bool allowTearing = false; // swapchain created with ALLOW_TEARING and not fullscreen-exclusive
    };
    PresentOverride computePresentOverride(IDXGISwapChain* sc);
    void recordPresentDuration(int64_t qpcDelta) noexcept;
    void recordFrameGapLocked() noexcept;
    void recordReadbackWait(int64_t qpcDelta) noexcept;
    void recordEncodeWait(int64_t qpcDelta) noexcept;
    CaptureTelemetry telemetrySnapshot() const;

    // Zero-copy NVENC pipeline
    bool startZeroCopy(const std::string& backend, int w, int h, DXGI_FORMAT fmt, const FfmpegConfig& ffCfg,
                       std::string& outReason);
    bool initZeroCopyD3d12(ID3D12Device* dev, DXGI_FORMAT fmt, int w, int h, std::string& outReason);
    bool initZeroCopyD3d11(ID3D11Device* dev, DXGI_FORMAT fmt, int w, int h, UINT sampleCount, std::string& outReason);
    bool initGlInteropLocked(std::string& outReason);
    void releaseGlInteropLocked();
    void releaseZeroCopyProducerLocked();
    bool fallbackToPipeLocked(const std::string& reason);
    int  acquireZeroCopySlot(bool isLockstep);
    void captureZeroCopyD3d12Locked(IDXGISwapChain* sc, ID3D12CommandQueue* queue, uint64_t copies, bool isLockstep);
    void captureZeroCopyD3d11Locked(ID3D11DeviceContext* ctx, ID3D11Texture2D* bb, const D3D11_TEXTURE2D_DESC& desc,
                                    uint64_t copies, bool isLockstep);
    void captureZeroCopyGlLocked(int w, int h, uint64_t copies, bool isLockstep);
    void noteSubmittedLocked(uint64_t copies);

    // Pacing helper: returns how many output frames to emit on this swap (0 = skip extra frame).
    uint64_t computeFramesToEmitLocked(bool isLockstep);
    bool     submitCpuFrame(const uint8_t* src, size_t rowPitch, int width, int height,
                            uint64_t repeatCount, bool isLockstep, bool pack10BitRgb = false);
    uint64_t discardPendingReadbacksLocked();

    // D3D11 helpers
    void inspectSwapChainLocked(IDXGISwapChain* sc);
    bool ensureStagingRingLocked(ID3D11Device* dev, const D3D11_TEXTURE2D_DESC& bbDesc);
    void releaseStagingRingLocked();
    void captureFrameD3D11Locked(ID3D11Device* dev, ID3D11DeviceContext* ctx, ID3D11Texture2D* backBuffer,
                                 const D3D11_TEXTURE2D_DESC& bbDesc, uint64_t copiesNeeded, bool isLockstep);
    void readStagingSlotLocked(ID3D11DeviceContext* ctx, int slot, bool isLockstep);
    void drainStagingLocked(ID3D11DeviceContext* ctx, bool isLockstep);

    // D3D12 3-slot readback ring + dedicated background readback worker helpers
    void recordDirectCommandQueue(ID3D12CommandQueue* queue);
    ID3D12CommandQueue* findDirectCommandQueueForDevice(ID3D12Device* dev) const;
    bool ensureD3d12ReadbackRingLocked(ID3D12Device* dev, const D3D12_RESOURCE_DESC& bbDesc);
    void waitD3d12IdleLocked(DWORD timeoutMs);
    void releaseD3d12ReadbackRingLocked();
    void captureFrameD3D12Locked(IDXGISwapChain* sc, ID3D12Device* dev, ID3D12CommandQueue* queue,
                                 uint64_t copiesNeeded, bool isLockstep);
    void drainD3d12ReadbackLocked();
    bool startD3d12ReadbackThread();
    bool stopD3d12ReadbackThread();
    static DWORD WINAPI d3d12ReadbackThreadProc(LPVOID param);
    void d3d12ReadbackLoop();

    // OpenGL 3-PBO helpers
    bool loadOpenGlFunctionsLocked();
    bool ensureGlPboRingLocked(void* glCtx, int w, int h);
    void releaseGlPboRingLocked();
    void captureFrameOpenGlLocked(void* glCtx, int w, int h, uint64_t copiesNeeded, bool isLockstep);
    void readGlPboSlotLocked(int slot, bool isLockstep);
    void drainGlPboLocked(bool isLockstep);

    bool allocateCpuRing(size_t frameBytes);
    void freeCpuRing();
    bool startEncoderThread();
    bool stopEncoderThread();
    static DWORD WINAPI encoderThreadProc(LPVOID param);
    void encoderLoop();

    void setLastError(const std::string& err);

    static constexpr int    kStagingSlots     = 3;
    static constexpr int    kMinCpuRingSlots  = 4;
    static constexpr int    kMaxCpuRingSlots  = 32;
    static constexpr size_t kCpuRingBudget    = 512ull * 1024ull * 1024ull; // ~512 MB cap

    mutable CRITICAL_SECTION mControlCs{};  // Serializes start/stop/step/mode control RPCs
    mutable CRITICAL_SECTION mHookInitCs{}; // Serializes lazy OpenGL/DXGI hook installation across pipe threads
    mutable CRITICAL_SECTION mRenderCs{};   // Protects swapchain/GL resources & render state
    bool                     mCsInitialized = false;

    void* mTargetPresent          = nullptr;
    void* mTargetPresentAlt       = nullptr;
    void* mTargetPresent1         = nullptr;
    void* mTargetPresent1Alt      = nullptr;
    void* mTargetResizeBuffers      = nullptr;
    void* mTargetResizeBuffersAlt   = nullptr;
    void* mTargetResizeBuffers1     = nullptr;
    void* mTargetExecuteCmdLists    = nullptr;
    void* mTargetWglSwapBuffers     = nullptr;
    void* mTargetGdiSwapBuffers     = nullptr;
    bool  mOpenGlHooksInstalled     = false;
    bool  mDxgiHooksInstalled       = false;
    bool  mD3d12HooksInstalled      = false;
    bool  mHooksInstalled           = false;

    // Observed per-backend renderer metadata
    std::string     mPreferredBackend  = "auto"; // "auto" | "d3d12" | "d3d11" | "opengl"
    std::string     mLastActiveBackend = "unknown";
    bool            mOpenGlObserved    = false;
    int             mGlWidth           = 0;
    int             mGlHeight          = 0;
    bool            mD3d11Observed     = false;
    bool            mD3d12Observed     = false;
    IDXGISwapChain* mObservedSwapChain = nullptr;
    HWND            mObservedHwnd      = nullptr;
    int             mD3dWidth          = 0;
    int             mD3dHeight         = 0;
    DXGI_FORMAT     mD3dFormat         = DXGI_FORMAT_UNKNOWN;
    UINT            mSampleCount       = 1;

    // D3D12 Direct CommandQueue registry (non-owning device->queue map, cleared on teardown)
    struct DeviceQueuePair {
        ID3D12Device*       device = nullptr;
        ID3D12CommandQueue* queue  = nullptr;
    };
    mutable SRWLOCK mD3d12QueueLock = SRWLOCK_INIT;
    DeviceQueuePair mD3d12Queues[8]{};

    // D3D12 3-slot pipelined readback ring + dedicated background readback worker
    struct D3d12ReadbackSlot {
        ID3D12CommandAllocator*           alloc      = nullptr;
        ID3D12GraphicsCommandList*        cmdList    = nullptr;
        ID3D12Resource*                   readback   = nullptr;
        D3D12_PLACED_SUBRESOURCE_FOOTPRINT footprint{};
        uint64_t                          totalBytes = 0;
        uint64_t                          fenceValue = 0;
        uint64_t                          copies     = 0;
        bool                              isLockstep = false;
        bool                              inReadback = false; // protected by mD3d12WorkerCs
    };
    ID3D12Device*     mD3d12RingDevice        = nullptr;
    ID3D12Fence*      mD3d12Fence             = nullptr;
    HANDLE            mD3d12FenceEvent        = nullptr;
    uint64_t          mD3d12NextFenceVal      = 1;
    uint64_t          mD3d12LastSubmittedFence = 0;
    int               mD3d12RingW             = 0;
    int               mD3d12RingH             = 0;
    DXGI_FORMAT       mD3d12RingFmt           = DXGI_FORMAT_UNKNOWN;
    uint64_t          mD3d12WriteIdx          = 0;
    D3d12ReadbackSlot mD3d12Slots[kStagingSlots]{};

    CRITICAL_SECTION  mD3d12WorkerCs{};
    HANDLE            mD3d12WorkerWakeEvent   = nullptr;
    HANDLE            mD3d12WorkerIdleEvent   = nullptr;
    HANDLE            mD3d12SlotFreeEvent     = nullptr;
    HANDLE            mD3d12WorkerFenceEvent  = nullptr;
    HANDLE            mD3d12WorkerThread      = nullptr;
    std::atomic<bool> mStoppingD3d12Worker{false};
    bool              mD3d12WorkerActive      = false;
    std::deque<int>   mD3d12PendingSlots;

    // D3D11 3-slot staging ring buffer
    ID3D11Texture2D* mStaging[kStagingSlots]{};
    ID3D11Texture2D* mResolveTex     = nullptr;
    int              mStagingW       = 0;
    int              mStagingH       = 0;
    DXGI_FORMAT      mStagingFmt     = DXGI_FORMAT_UNKNOWN;
    uint64_t         mStageWriteIdx  = 0;
    uint64_t         mStageCopies[kStagingSlots]{}; // pending output copies per slot (0 = empty)

    // OpenGL 3-slot PBO ring + fence syncs
    bool             mGlFuncsLoaded            = false;
    bool             mGlHasPbo                 = false;
    void*            mGlContext                = nullptr;
    unsigned int     mGlPbos[kStagingSlots]{};
    void*            mGlFences[kStagingSlots]{};
    int              mGlPboW                   = 0;
    int              mGlPboH                   = 0;
    uint64_t         mGlPboWriteIdx            = 0;
    uint64_t         mGlPboCopies[kStagingSlots]{};
    bool             mGlSwapIntervalOverridden = false;
    int              mGlSavedSwapInterval      = 1;

    // Recording & pacing state
    std::atomic<bool>     mRecording{false};
    std::atomic<bool>     mResizeMismatch{false};
    int                   mRecWidth         = 0;
    int                   mRecHeight        = 0;
    int                   mRecOutWidth      = 0;
    int                   mRecOutHeight     = 0;
    double                mRecLetterbox     = 0.0;
    int                   mRecFps           = 60;
    bool                  mRecZeroDrop      = true;
    std::string           mRecBackend;
    std::string           mRecOutputPath;
    double                mRecStartRealSec  = 0.0;
    bool                  mRecVirtAnchored  = false;
    double                mRecStartVirtSec  = 0.0;
    uint64_t              mPacedSubmits     = 0;
    uint64_t              mMaxFrames        = 0;
    uint64_t              mSubmittedBudget  = 0;
    std::atomic<bool>     mMaxFramesReached{false};
    std::atomic<uint64_t> mFramesCaptured{0};
    std::atomic<uint64_t> mFramesDropped{0};
    std::atomic<uint64_t> mSteppedFrames{0};

    // Event pulsed on each lockstep swap (for optional cinema_step_frame callers)
    HANDLE                mStepDoneEvent = nullptr;

    // Stop-time flush of in-flight GPU readbacks (performed on render thread on next swap)
    std::atomic<bool>     mFlushRequested{false};
    HANDLE                mFlushDoneEvent = nullptr;

    // CPU frame ring buffer & async encoder thread
    CRITICAL_SECTION                  mQueueCs{};
    HANDLE                            mQueueReadyEvent = nullptr;
    HANDLE                            mQueueSpaceEvent = nullptr;
    HANDLE                            mEncoderThread   = nullptr;
    std::atomic<bool>                 mStoppingEncoder{false};
    std::vector<std::unique_ptr<uint8_t[]>> mCpuBuffers;
    std::deque<int>                         mFreeSlots;
    std::deque<int>                         mReadySlots;
    size_t                                  mFrameBytes   = 0;
    std::atomic<int>                        mCpuRingSlots{0};

    FfmpegPipe mFfmpeg;
    FfmpegConfig mRecFfCfg{}; // kept for one-shot zero-copy -> pipe runtime fallback

    // Zero-copy NVENC pipeline state
    std::unique_ptr<NvencEncoder> mNvenc;
    std::atomic<bool>  mZeroCopyActive{false};
    std::string        mRequestedPipeline = "pipe";
    std::string        mActivePipeline    = "pipe";
    std::string        mFallbackReason;
    bool               mRecFastStop       = true;
    mutable int        mZeroCopyProbe     = -1; // -1 unknown, 0 unavailable, 1 available
    mutable std::string mZeroCopyProbeReason;
    double             mZcFinalEncodeMs      = 0.0; // last zero-copy take (after encoder teardown)
    uint64_t           mZcFinalFramesWritten = 0;
    uint64_t           mZcFinalDropped       = 0;

    static constexpr int kZcSlots = NvencEncoder::kInputSlots;
    ID3D12Device*              mZcD3d12Dev   = nullptr;
    ID3D12Resource*            mZcD3d12Tex[kZcSlots]{};
    ID3D12CommandAllocator*    mZcD3d12Alloc[kZcSlots]{};
    ID3D12GraphicsCommandList* mZcD3d12Cmd[kZcSlots]{};
    ID3D12Fence*               mZcD3d12Fence = nullptr;
    HANDLE                     mZcD3d12FenceEvent = nullptr;
    uint64_t                   mZcD3d12SlotFence[kZcSlots]{};
    ID3D11Device*              mZcD3d11Dev   = nullptr;
    ID3D11Texture2D*           mZcD3d11Tex[kZcSlots]{};
    ID3D11Texture2D*           mZcD3d11Resolve = nullptr;
    ID3D11Fence*               mZcD3d11Fence = nullptr;
    uint64_t                   mZcFenceValue = 0;
    int                        mZcW          = 0;
    int                        mZcH          = 0;
    DXGI_FORMAT                mZcFmt        = DXGI_FORMAT_UNKNOWN;

    // OpenGL WGL_NV_DX_interop2 producer
    bool         mGlZcReady    = false;
    bool         mGlZcFailed   = false;
    void*        mGlZcCtx      = nullptr;
    HANDLE       mGlZcDevice   = nullptr;
    HANDLE       mGlZcObjs[kZcSlots]{};
    ID3D11Texture2D* mGlZcStage[kZcSlots]{}; // plain interop-registered textures (NT-shared ones can't be registered)
    unsigned int mGlZcTex[kZcSlots]{};
    unsigned int mGlZcFbo[kZcSlots]{};

    // Tearing support cache (per swapchain)
    IDXGISwapChain* mTearCacheSc      = nullptr;
    bool            mTearCacheAllowed = false;

    // Per-frame telemetry (microsecond sums + counts)
    std::atomic<uint64_t> mTmGapUs{0};
    std::atomic<uint64_t> mTmGapN{0};
    std::atomic<uint64_t> mTmPresentUs{0};
    std::atomic<uint64_t> mTmPresentN{0};
    std::atomic<uint64_t> mTmReadbackUs{0};
    std::atomic<uint64_t> mTmReadbackN{0};
    std::atomic<uint64_t> mTmEncodeUs{0};
    std::atomic<uint64_t> mTmEncodeN{0};
    int64_t               mTmLastSwapQpc = 0;

    mutable SRWLOCK mMetaLock = SRWLOCK_INIT;
    std::string     mLastError;
};

} // namespace nemc_cinema::hook
