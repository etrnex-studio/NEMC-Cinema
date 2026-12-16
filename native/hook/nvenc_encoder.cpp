#include "nvenc_encoder.hpp"
#include "nvenc_abi.hpp"
#include "virtual_clock.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace nemc_cinema::hook {

namespace {

using CreateDxgiFactory1Fn = HRESULT(WINAPI*)(REFIID, void**);

constexpr UINT kNvidiaVendorId = 0x10DE;

template <typename T>
void safeRelease(T*& p) {
    if (p) {
        p->Release();
        p = nullptr;
    }
}

std::string hrHex(HRESULT hr) {
    char buf[16];
    snprintf(buf, sizeof(buf), "0x%08lX", static_cast<unsigned long>(hr));
    return buf;
}

bool isVpInputFormat(DXGI_FORMAT fmt) {
    return fmt == DXGI_FORMAT_B8G8R8A8_UNORM || fmt == DXGI_FORMAT_R8G8B8A8_UNORM ||
           fmt == DXGI_FORMAT_R10G10B10A2_UNORM || fmt == DXGI_FORMAT_B8G8R8X8_UNORM;
}

HMODULE loadNvencDll() {
    HMODULE mod = LoadLibraryExW(nvenc::dllName(), nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!mod) {
        mod = LoadLibraryW(nvenc::dllName());
    }
    return mod;
}

} // namespace

// Probe

bool NvencEncoder::probeAvailable(std::string& outReason) {
    HMODULE mod = loadNvencDll();
    if (!mod) {
        outReason = "nvEncodeAPI64.dll not found (NVIDIA driver with NVENC required)";
        return false;
    }
    auto getMax = reinterpret_cast<nvenc::PfnGetMaxSupportedVersion>(
        GetProcAddress(mod, "NvEncodeAPIGetMaxSupportedVersion"));
    auto create = reinterpret_cast<nvenc::PfnCreateInstance>(GetProcAddress(mod, "NvEncodeAPICreateInstance"));
    bool ok = false;
    if (!getMax || !create) {
        outReason = "nvEncodeAPI64.dll is missing NvEncodeAPICreateInstance/NvEncodeAPIGetMaxSupportedVersion";
    } else {
        uint32_t ver = 0;
        if (getMax(&ver) != NV_ENC_SUCCESS) {
            outReason = "NvEncodeAPIGetMaxSupportedVersion failed";
        } else if (ver < nvenc::kTargetPackedVersion) {
            outReason = "NVENC driver API " + std::to_string(ver >> 4) + "." + std::to_string(ver & 0xF) +
                        " is older than required 11.1 (update NVIDIA driver)";
        } else {
            ok = true;
        }
    }
    FreeLibrary(mod);
    return ok;
}

// Lifetime

NvencEncoder::~NvencEncoder() {
    if (!mFinished) {
        finish(3000, true);
    }
    if (mCsInit) {
        DeleteCriticalSection(&mCs);
        mCsInit = false;
    }
    if (mWorkEvent) { CloseHandle(mWorkEvent); mWorkEvent = nullptr; }
    if (mSlotEvent) { CloseHandle(mSlotEvent); mSlotEvent = nullptr; }
    if (mIdleEvent) { CloseHandle(mIdleEvent); mIdleEvent = nullptr; }
}

void NvencEncoder::setError(const std::string& err) {
    AcquireSRWLockExclusive(&mErrLock);
    if (mLastError.empty()) {
        mLastError = err;
    }
    ReleaseSRWLockExclusive(&mErrLock);
    mFailed.store(true, std::memory_order_release);
}

std::string NvencEncoder::lastError() const {
    AcquireSRWLockShared(&mErrLock);
    std::string copy = mLastError;
    ReleaseSRWLockShared(&mErrLock);
    return copy;
}

double NvencEncoder::avgEncodeMs() const noexcept {
    const uint64_t n = mEncodeCount.load(std::memory_order_acquire);
    if (n == 0) return 0.0;
    return static_cast<double>(mEncodeUsSum.load(std::memory_order_acquire)) / 1000.0 / static_cast<double>(n);
}

ID3D11Texture2D* NvencEncoder::inputTexture(int slot) const noexcept {
    if (slot < 0 || slot >= mInputCount) return nullptr;
    return mInputs[slot];
}

bool NvencEncoder::initialize(const NvencEncoderConfig& cfg, std::string& outError) {
    mCfg = cfg;
    mCfg.outWidth  = (std::max(2, cfg.outWidth) + 1) & ~1;
    mCfg.outHeight = (std::max(2, cfg.outHeight) + 1) & ~1;
    mCfg.fps       = std::clamp(cfg.fps, 1, 240);
    if (mCfg.codec != "hevc_nvenc" && mCfg.codec != "h264_nvenc") {
        outError = "Zero-copy NVENC requires codec hevc_nvenc or h264_nvenc (got " + mCfg.codec + ")";
        return false;
    }
    if (cfg.inWidth <= 0 || cfg.inHeight <= 0) {
        outError = "Invalid zero-copy input size";
        return false;
    }
    if (!isVpInputFormat(cfg.inFormat)) {
        outError = "Unsupported zero-copy input DXGI_FORMAT=" + std::to_string(static_cast<int>(cfg.inFormat));
        return false;
    }

    if (!mCsInit) {
        InitializeCriticalSection(&mCs);
        mCsInit = true;
    }
    mWorkEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    mSlotEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    mIdleEvent = CreateEventW(nullptr, TRUE, TRUE, nullptr);
    if (!mWorkEvent || !mSlotEvent || !mIdleEvent) {
        outError = "CreateEventW failed for NVENC encoder";
        return false;
    }

    if (!createDevice(outError) || !createVideoProcessor(outError) || !openNvenc(outError)) {
        releaseAll(true);
        mFinished = true;
        return false;
    }

    FfmpegConfig mux{};
    mux.outputPath     = cfg.outputPath;
    mux.ffmpegPath     = cfg.ffmpegPath;
    mux.codec          = mCfg.codec;
    mux.width          = mCfg.outWidth;
    mux.height         = mCfg.outHeight;
    mux.fps            = mCfg.fps;
    mux.fastStop       = cfg.fastStop;
    mux.muxOnly        = true;
    mux.muxInputFormat = (mCfg.codec == "h264_nvenc") ? "h264" : "hevc";
    if (!mMux.start(mux, outError)) {
        releaseAll(true);
        mFinished = true;
        return false;
    }

    mStopping.store(false, std::memory_order_release);
    mThread = CreateThread(nullptr, 0, &NvencEncoder::workerThreadProc, this, 0, nullptr);
    if (!mThread) {
        mMux.stop(2000);
        releaseAll(true);
        mFinished = true;
        outError = "Failed to start NVENC worker thread";
        return false;
    }
    return true;
}

bool NvencEncoder::createDevice(std::string& outError) {
    mDxgiMod = LoadLibraryW(L"dxgi.dll");
    mD3d11Mod = LoadLibraryW(L"d3d11.dll");
    if (!mDxgiMod || !mD3d11Mod) {
        outError = "Failed to load dxgi.dll/d3d11.dll for zero-copy encoder";
        return false;
    }
    auto createFactory = reinterpret_cast<CreateDxgiFactory1Fn>(GetProcAddress(mDxgiMod, "CreateDXGIFactory1"));
    auto createDevice  = reinterpret_cast<PFN_D3D11_CREATE_DEVICE>(GetProcAddress(mD3d11Mod, "D3D11CreateDevice"));
    if (!createFactory || !createDevice) {
        outError = "CreateDXGIFactory1/D3D11CreateDevice not found";
        return false;
    }

    IDXGIFactory1* factory = nullptr;
    HRESULT hr = createFactory(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory));
    if (FAILED(hr) || !factory) {
        outError = "CreateDXGIFactory1 failed (hr=" + hrHex(hr) + ")";
        return false;
    }

    IDXGIAdapter1* chosen = nullptr;
    DXGI_ADAPTER_DESC1 chosenDesc{};
    for (UINT i = 0;; ++i) {
        IDXGIAdapter1* adapter = nullptr;
        if (factory->EnumAdapters1(i, &adapter) == DXGI_ERROR_NOT_FOUND) break;
        if (!adapter) continue;
        DXGI_ADAPTER_DESC1 desc{};
        adapter->GetDesc1(&desc);
        const bool luidMatch = mCfg.hasAdapterLuid &&
                               desc.AdapterLuid.LowPart == mCfg.adapterLuid.LowPart &&
                               desc.AdapterLuid.HighPart == mCfg.adapterLuid.HighPart;
        const bool nvidiaFallback = !mCfg.hasAdapterLuid && desc.VendorId == kNvidiaVendorId &&
                                    (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) == 0;
        if (luidMatch || (nvidiaFallback && !chosen)) {
            safeRelease(chosen);
            chosen     = adapter;
            chosenDesc = desc;
            if (luidMatch) break;
            continue;
        }
        adapter->Release();
    }
    factory->Release();

    if (!chosen) {
        outError = mCfg.hasAdapterLuid ? "Game GPU adapter (LUID) not found for zero-copy encoder"
                                       : "No NVIDIA GPU adapter found for zero-copy encoder";
        return false;
    }
    if (chosenDesc.VendorId != kNvidiaVendorId) {
        char buf[96];
        snprintf(buf, sizeof(buf), "Game GPU is not NVIDIA (VendorId=0x%04X); zero-copy NVENC unavailable",
                 chosenDesc.VendorId);
        chosen->Release();
        outError = buf;
        return false;
    }

    const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    D3D_FEATURE_LEVEL got{};
    mChosenLuid = chosenDesc.AdapterLuid;
    hr = createDevice(chosen, D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                      D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                      levels, static_cast<UINT>(sizeof(levels) / sizeof(levels[0])), D3D11_SDK_VERSION,
                      &mDevice, &got, &mCtx);
    chosen->Release();
    if (FAILED(hr) || !mDevice || !mCtx) {
        outError = "D3D11CreateDevice (zero-copy, VIDEO_SUPPORT) failed (hr=" + hrHex(hr) + ")";
        return false;
    }

    // Serialize immediate-context access (worker thread + WGL_NV_DX_interop2 lock/unlock on GL thread).
    ID3D11Multithread* mt = nullptr;
    if (SUCCEEDED(mCtx->QueryInterface(__uuidof(ID3D11Multithread), reinterpret_cast<void**>(&mt))) && mt) {
        mt->SetMultithreadProtected(TRUE);
        mt->Release();
    }
    mCtx->QueryInterface(__uuidof(ID3D11DeviceContext4), reinterpret_cast<void**>(&mCtx4));

    if (FAILED(mDevice->QueryInterface(__uuidof(ID3D11VideoDevice), reinterpret_cast<void**>(&mVideoDevice))) ||
        !mVideoDevice ||
        FAILED(mCtx->QueryInterface(__uuidof(ID3D11VideoContext), reinterpret_cast<void**>(&mVideoCtx))) ||
        !mVideoCtx) {
        outError = "ID3D11VideoDevice/ID3D11VideoContext unavailable on zero-copy device";
        return false;
    }
    return true;
}

void NvencEncoder::computeRects(RECT& outSrc, RECT& outDst) const {
    const int inW  = mCfg.inWidth;
    const int inH  = mCfg.inHeight;
    const int outW = mCfg.outWidth;
    const int outH = mCfg.outHeight;

    // Fit (force_original_aspect_ratio=decrease) + center pad, identical to the FFmpeg pipe filtergraph.
    double fx = 0.0, fy = 0.0, fw = static_cast<double>(outW), fh = static_cast<double>(outH);
    if (inW != outW || inH != outH) {
        const double scale = std::min(static_cast<double>(outW) / inW, static_cast<double>(outH) / inH);
        fw = std::floor(inW * scale / 2.0 + 0.5) * 2.0;
        fh = std::floor(inH * scale / 2.0 + 0.5) * 2.0;
        fw = std::min(fw, static_cast<double>(outW));
        fh = std::min(fh, static_cast<double>(outH));
        fx = std::floor((outW - fw) / 2.0);
        fy = std::floor((outH - fh) / 2.0);
    }

    // Cinema letterbox band (black bars drawn over the fitted picture, like FFmpeg drawbox).
    double bandTop = 0.0, bandBottom = static_cast<double>(outH);
    if (std::isfinite(mCfg.letterboxAspect) && mCfg.letterboxAspect >= 1.0 && mCfg.letterboxAspect <= 4.0) {
        const double activeH = std::round(static_cast<double>(outW) / mCfg.letterboxAspect);
        if (activeH > 0.0 && activeH < outH) {
            const double barH = std::floor((outH - activeH) / 2.0);
            bandTop    = barH;
            bandBottom = outH - barH;
        }
    }

    const double dTop    = std::max(fy, bandTop);
    const double dBottom = std::min(fy + fh, bandBottom);
    const double sy0     = (dTop - fy) / fh * inH;
    const double sy1     = (dBottom - fy) / fh * inH;

    outDst.left   = static_cast<LONG>(fx);
    outDst.right  = static_cast<LONG>(fx + fw);
    outDst.top    = static_cast<LONG>(dTop);
    outDst.bottom = static_cast<LONG>(std::max(dTop + 2.0, dBottom));

    outSrc.left   = 0;
    outSrc.right  = inW;
    outSrc.top    = static_cast<LONG>(std::clamp(std::floor(sy0 + 0.5), 0.0, static_cast<double>(inH - 1)));
    outSrc.bottom = static_cast<LONG>(std::clamp(std::floor(sy1 + 0.5), static_cast<double>(outSrc.top + 1),
                                                 static_cast<double>(inH)));
}

bool NvencEncoder::createVideoProcessor(std::string& outError) {
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
    cd.InputFrameFormat            = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    cd.InputFrameRate.Numerator    = static_cast<UINT>(mCfg.fps);
    cd.InputFrameRate.Denominator  = 1;
    cd.InputWidth                  = static_cast<UINT>(mCfg.inWidth);
    cd.InputHeight                 = static_cast<UINT>(mCfg.inHeight);
    cd.OutputFrameRate.Numerator   = static_cast<UINT>(mCfg.fps);
    cd.OutputFrameRate.Denominator = 1;
    cd.OutputWidth                 = static_cast<UINT>(mCfg.outWidth);
    cd.OutputHeight                = static_cast<UINT>(mCfg.outHeight);
    cd.Usage                       = D3D11_VIDEO_USAGE_OPTIMAL_QUALITY;

    HRESULT hr = mVideoDevice->CreateVideoProcessorEnumerator(&cd, &mVpEnum);
    if (FAILED(hr) || !mVpEnum) {
        outError = "CreateVideoProcessorEnumerator failed (hr=" + hrHex(hr) + ")";
        return false;
    }
    UINT inFlags = 0, outFlags = 0;
    mVpEnum->CheckVideoProcessorFormat(mCfg.inFormat, &inFlags);
    mVpEnum->CheckVideoProcessorFormat(DXGI_FORMAT_NV12, &outFlags);
    if ((inFlags & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT) == 0) {
        outError = "VideoProcessor does not support input DXGI_FORMAT=" + std::to_string(static_cast<int>(mCfg.inFormat));
        return false;
    }
    if ((outFlags & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT) == 0) {
        outError = "VideoProcessor does not support NV12 output";
        return false;
    }

    hr = mVideoDevice->CreateVideoProcessor(mVpEnum, 0, &mVp);
    if (FAILED(hr) || !mVp) {
        outError = "CreateVideoProcessor failed (hr=" + hrHex(hr) + ")";
        return false;
    }

    D3D11_TEXTURE2D_DESC td{};
    td.Width            = static_cast<UINT>(mCfg.outWidth);
    td.Height           = static_cast<UINT>(mCfg.outHeight);
    td.MipLevels        = 1;
    td.ArraySize        = 1;
    td.Format           = DXGI_FORMAT_NV12;
    td.SampleDesc.Count = 1;
    td.Usage            = D3D11_USAGE_DEFAULT;
    td.BindFlags        = D3D11_BIND_RENDER_TARGET;
    hr = mDevice->CreateTexture2D(&td, nullptr, &mNv12);
    if (FAILED(hr) || !mNv12) {
        outError = "CreateTexture2D(NV12) failed (hr=" + hrHex(hr) + ")";
        return false;
    }
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
    ovd.ViewDimension      = D3D11_VPOV_DIMENSION_TEXTURE2D;
    ovd.Texture2D.MipSlice = 0;
    hr = mVideoDevice->CreateVideoProcessorOutputView(mNv12, mVpEnum, &ovd, &mNv12View);
    if (FAILED(hr) || !mNv12View) {
        outError = "CreateVideoProcessorOutputView(NV12) failed (hr=" + hrHex(hr) + ")";
        return false;
    }

    // Exact BT.709: full-range RGB (G2.2) in -> studio/TV-range YCbCr BT.709 out.
    ID3D11VideoContext1* vc1 = nullptr;
    if (SUCCEEDED(mVideoCtx->QueryInterface(__uuidof(ID3D11VideoContext1), reinterpret_cast<void**>(&vc1))) && vc1) {
        vc1->VideoProcessorSetStreamColorSpace1(mVp, 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
        vc1->VideoProcessorSetOutputColorSpace1(mVp, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
        vc1->Release();
    } else {
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE inCs{};
        inCs.RGB_Range     = 0; // full
        inCs.YCbCr_Matrix  = 1; // BT.709
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
        outCs.RGB_Range     = 0;
        outCs.YCbCr_Matrix  = 1;
        outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
        mVideoCtx->VideoProcessorSetStreamColorSpace(mVp, 0, &inCs);
        mVideoCtx->VideoProcessorSetOutputColorSpace(mVp, &outCs);
    }

    RECT src{}, dst{};
    computeRects(src, dst);
    RECT full{0, 0, mCfg.outWidth, mCfg.outHeight};
    mVideoCtx->VideoProcessorSetStreamFrameFormat(mVp, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
    mVideoCtx->VideoProcessorSetStreamAutoProcessingMode(mVp, 0, FALSE);
    mVideoCtx->VideoProcessorSetStreamSourceRect(mVp, 0, TRUE, &src);
    mVideoCtx->VideoProcessorSetStreamDestRect(mVp, 0, TRUE, &dst);
    mVideoCtx->VideoProcessorSetOutputTargetRect(mVp, TRUE, &full);
    D3D11_VIDEO_COLOR black{};
    black.RGBA.R = 0.0f;
    black.RGBA.G = 0.0f;
    black.RGBA.B = 0.0f;
    black.RGBA.A = 1.0f;
    mVideoCtx->VideoProcessorSetOutputBackgroundColor(mVp, FALSE, &black);
    return true;
}

bool NvencEncoder::openNvenc(std::string& outError) {
    mNvencMod = loadNvencDll();
    if (!mNvencMod) {
        outError = "nvEncodeAPI64.dll not found";
        return false;
    }
    auto getMax = reinterpret_cast<nvenc::PfnGetMaxSupportedVersion>(
        GetProcAddress(mNvencMod, "NvEncodeAPIGetMaxSupportedVersion"));
    auto create = reinterpret_cast<nvenc::PfnCreateInstance>(GetProcAddress(mNvencMod, "NvEncodeAPICreateInstance"));
    if (!getMax || !create) {
        outError = "NVENC entry points missing";
        return false;
    }
    uint32_t maxVer = 0;
    if (getMax(&maxVer) != NV_ENC_SUCCESS || maxVer < nvenc::kTargetPackedVersion) {
        outError = "NVENC driver API too old (need >= 11.1)";
        return false;
    }

    mFn = new NV_ENCODE_API_FUNCTION_LIST{};
    mFn->version = NV_ENCODE_API_FUNCTION_LIST_VER;
    if (create(mFn) != NV_ENC_SUCCESS || !mFn->nvEncOpenEncodeSessionEx) {
        outError = "NvEncodeAPICreateInstance failed";
        return false;
    }

    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS op{};
    op.version    = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
    op.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
    op.device     = mDevice;
    op.apiVersion = NVENCAPI_VERSION;
    NVENCSTATUS st = mFn->nvEncOpenEncodeSessionEx(&op, &mEncoder);
    if (st != NV_ENC_SUCCESS || !mEncoder) {
        outError = "nvEncOpenEncodeSessionEx failed (status=" + std::to_string(static_cast<int>(st)) + ")";
        mEncoder = nullptr;
        return false;
    }

    const bool hevc     = (mCfg.codec == "hevc_nvenc");
    const GUID codecGuid = hevc ? NV_ENC_CODEC_HEVC_GUID : NV_ENC_CODEC_H264_GUID;

    // Heap-allocate large structs (several KB each) to keep render/pipe thread stacks small.
    auto* preset = new NV_ENC_PRESET_CONFIG{};
    preset->version           = NV_ENC_PRESET_CONFIG_VER;
    preset->presetCfg.version = NV_ENC_CONFIG_VER;
    st = mFn->nvEncGetEncodePresetConfigEx(mEncoder, codecGuid, NV_ENC_PRESET_P4_GUID,
                                           NV_ENC_TUNING_INFO_HIGH_QUALITY, preset);
    if (st != NV_ENC_SUCCESS) {
        delete preset;
        outError = "nvEncGetEncodePresetConfigEx(P4, HQ) failed (status=" + std::to_string(static_cast<int>(st)) + ")";
        return false;
    }

    auto* cfg = new NV_ENC_CONFIG(preset->presetCfg);
    delete preset;
    cfg->version        = NV_ENC_CONFIG_VER;
    cfg->gopLength      = static_cast<uint32_t>(mCfg.fps * 2);
    cfg->frameIntervalP = 1; // no B-frames: 1 input -> 1 output access unit, zero reorder delay
    auto& rc = cfg->rcParams;
    rc.rateControlMode = NV_ENC_PARAMS_RC_VBR;
    rc.enableAQ        = 1;
    rc.aqStrength      = 8;
    rc.targetQuality   = static_cast<uint8_t>(std::clamp(mCfg.crf > 0 ? mCfg.crf : 16, 1, 51));
    rc.targetQualityLSB = 0;
    if (mCfg.bitrateKbps > 0) {
        rc.averageBitRate = static_cast<uint32_t>(mCfg.bitrateKbps) * 1000u;
        rc.maxBitRate     = static_cast<uint32_t>(std::max(mCfg.bitrateKbps, (mCfg.bitrateKbps * 3) / 2)) * 1000u;
        rc.vbvBufferSize  = static_cast<uint32_t>(mCfg.bitrateKbps) * 2000u;
    } else {
        rc.averageBitRate = 0;          // pure constant-quality VBR (== ffmpeg -cq N -b:v 0)
        rc.maxBitRate     = 60000000u;  // == -maxrate 60000k
        rc.vbvBufferSize  = 120000000u; // == -bufsize 120000k
    }

    auto setVui = [](NV_ENC_CONFIG_H264_VUI_PARAMETERS& vui) {
        vui.videoSignalTypePresentFlag   = 1;
        vui.videoFormat                  = 5; // unspecified
        vui.videoFullRangeFlag           = 0; // TV / limited range
        vui.colourDescriptionPresentFlag = 1;
        vui.colourPrimaries              = 1; // BT.709
        vui.transferCharacteristics      = 1; // BT.709
        vui.colourMatrix                 = 1; // BT.709
    };
    if (hevc) {
        auto& h = cfg->encodeCodecConfig.hevcConfig;
        h.idrPeriod           = cfg->gopLength;
        h.repeatSPSPPS        = 1;
        h.chromaFormatIDC     = 1;
        h.pixelBitDepthMinus8 = 0;
        setVui(h.hevcVUIParameters);
    } else {
        auto& h = cfg->encodeCodecConfig.h264Config;
        h.idrPeriod       = cfg->gopLength;
        h.repeatSPSPPS    = 1;
        h.chromaFormatIDC = 1;
        setVui(h.h264VUIParameters);
    }

    auto* init = new NV_ENC_INITIALIZE_PARAMS{};
    init->version           = NV_ENC_INITIALIZE_PARAMS_VER;
    init->encodeGUID        = codecGuid;
    init->presetGUID        = NV_ENC_PRESET_P4_GUID;
    init->tuningInfo        = NV_ENC_TUNING_INFO_HIGH_QUALITY;
    init->encodeWidth       = static_cast<uint32_t>(mCfg.outWidth);
    init->encodeHeight      = static_cast<uint32_t>(mCfg.outHeight);
    init->darWidth          = static_cast<uint32_t>(mCfg.outWidth);
    init->darHeight         = static_cast<uint32_t>(mCfg.outHeight);
    init->maxEncodeWidth    = static_cast<uint32_t>(mCfg.outWidth);
    init->maxEncodeHeight   = static_cast<uint32_t>(mCfg.outHeight);
    init->frameRateNum      = static_cast<uint32_t>(mCfg.fps);
    init->frameRateDen      = 1;
    init->enablePTD         = 1;
    init->enableEncodeAsync = 0; // synchronous: nvEncLockBitstream blocks on worker thread only
    init->bufferFormat      = NV_ENC_BUFFER_FORMAT_NV12;
    init->encodeConfig      = cfg;
    st = mFn->nvEncInitializeEncoder(mEncoder, init);
    delete init;
    delete cfg;
    if (st != NV_ENC_SUCCESS) {
        outError = "nvEncInitializeEncoder failed (status=" + std::to_string(static_cast<int>(st)) + ")";
        return false;
    }

    NV_ENC_REGISTER_RESOURCE reg{};
    reg.version            = NV_ENC_REGISTER_RESOURCE_VER;
    reg.resourceType       = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
    reg.width              = static_cast<uint32_t>(mCfg.outWidth);
    reg.height             = static_cast<uint32_t>(mCfg.outHeight);
    reg.pitch              = 0;
    reg.subResourceIndex   = 0;
    reg.resourceToRegister = mNv12;
    reg.bufferFormat       = NV_ENC_BUFFER_FORMAT_NV12;
    reg.bufferUsage        = NV_ENC_INPUT_IMAGE;
    st = mFn->nvEncRegisterResource(mEncoder, &reg);
    if (st != NV_ENC_SUCCESS || !reg.registeredResource) {
        outError = "nvEncRegisterResource(NV12) failed (status=" + std::to_string(static_cast<int>(st)) + ")";
        return false;
    }
    mRegisteredNv12 = reg.registeredResource;

    NV_ENC_CREATE_BITSTREAM_BUFFER bs{};
    bs.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
    st = mFn->nvEncCreateBitstreamBuffer(mEncoder, &bs);
    if (st != NV_ENC_SUCCESS || !bs.bitstreamBuffer) {
        outError = "nvEncCreateBitstreamBuffer failed (status=" + std::to_string(static_cast<int>(st)) + ")";
        return false;
    }
    mBitstream = bs.bitstreamBuffer;
    return true;
}

bool NvencEncoder::createInputViews(std::string& outError) {
    for (int i = 0; i < mInputCount; ++i) {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
        ivd.FourCC               = 0;
        ivd.ViewDimension        = D3D11_VPIV_DIMENSION_TEXTURE2D;
        ivd.Texture2D.MipSlice   = 0;
        ivd.Texture2D.ArraySlice = 0;
        HRESULT hr = mVideoDevice->CreateVideoProcessorInputView(mInputs[i], mVpEnum, &ivd, &mInputViews[i]);
        if (FAILED(hr) || !mInputViews[i]) {
            outError = "CreateVideoProcessorInputView failed (slot " + std::to_string(i) + ", hr=" + hrHex(hr) + ")";
            return false;
        }
    }
    EnterCriticalSection(&mCs);
    mFreeSlots.clear();
    for (int i = 0; i < mInputCount; ++i) {
        mFreeSlots.push_back(i);
    }
    LeaveCriticalSection(&mCs);
    return true;
}

bool NvencEncoder::attachSharedInputs(const HANDLE* textureHandles, int count, HANDLE fenceHandle,
                                      std::string& outError) {
    if (!mDevice || count <= 0 || count > kInputSlots || !textureHandles) {
        outError = "Invalid zero-copy shared input attachment";
        return false;
    }
    ID3D11Device1* dev1 = nullptr;
    ID3D11Device5* dev5 = nullptr;
    if (FAILED(mDevice->QueryInterface(__uuidof(ID3D11Device1), reinterpret_cast<void**>(&dev1))) || !dev1 ||
        FAILED(mDevice->QueryInterface(__uuidof(ID3D11Device5), reinterpret_cast<void**>(&dev5))) || !dev5 ||
        !mCtx4) {
        safeRelease(dev1);
        safeRelease(dev5);
        outError = "ID3D11Device1/ID3D11Device5/ID3D11DeviceContext4 unavailable (Windows 10 1703+ required)";
        return false;
    }
    bool ok = true;
    for (int i = 0; i < count && ok; ++i) {
        HRESULT hr = dev1->OpenSharedResource1(textureHandles[i], __uuidof(ID3D11Texture2D),
                                               reinterpret_cast<void**>(&mInputs[i]));
        if (FAILED(hr) || !mInputs[i]) {
            outError = "OpenSharedResource1(shared input " + std::to_string(i) + ") failed (hr=" + hrHex(hr) + ")";
            ok = false;
        }
    }
    if (ok && fenceHandle) {
        HRESULT hr = dev5->OpenSharedFence(fenceHandle, __uuidof(ID3D11Fence), reinterpret_cast<void**>(&mFence));
        if (FAILED(hr) || !mFence) {
            outError = "OpenSharedFence failed (hr=" + hrHex(hr) + ")";
            ok = false;
        }
    }
    dev1->Release();
    dev5->Release();
    if (!ok) return false;
    mInputCount = count;
    return createInputViews(outError);
}

bool NvencEncoder::createLocalInputs(std::string& outError) {
    if (!mDevice) {
        outError = "Zero-copy encoder device not initialized";
        return false;
    }
    D3D11_TEXTURE2D_DESC td{};
    td.Width            = static_cast<UINT>(mCfg.inWidth);
    td.Height           = static_cast<UINT>(mCfg.inHeight);
    td.MipLevels        = 1;
    td.ArraySize        = 1;
    td.Format           = mCfg.inFormat;
    td.SampleDesc.Count = 1;
    td.Usage            = D3D11_USAGE_DEFAULT;
    td.BindFlags        = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    for (int i = 0; i < kInputSlots; ++i) {
        HRESULT hr = mDevice->CreateTexture2D(&td, nullptr, &mInputs[i]);
        if (FAILED(hr) || !mInputs[i]) {
            outError = "CreateTexture2D(local zero-copy input) failed (hr=" + hrHex(hr) + ")";
            return false;
        }
    }
    mInputCount = kInputSlots;
    return createInputViews(outError);
}

// Producer API

int NvencEncoder::acquireSlot(DWORD timeoutMs) {
    if (!mCsInit || mInputCount == 0) return -1;
    const uint64_t deadline = VirtualClock::instance().realTick64() + timeoutMs;
    while (true) {
        EnterCriticalSection(&mCs);
        int slot = -1;
        if (!mFreeSlots.empty()) {
            slot = mFreeSlots.front();
            mFreeSlots.pop_front();
        }
        LeaveCriticalSection(&mCs);
        if (slot >= 0) return slot;
        if (mStopping.load(std::memory_order_acquire)) return -1;
        const uint64_t now = VirtualClock::instance().realTick64();
        if (now >= deadline) return -1;
        WaitForSingleObject(mSlotEvent, static_cast<DWORD>(std::min<uint64_t>(deadline - now, 20)));
    }
}

void NvencEncoder::submitSlot(int slot, uint64_t fenceValue, uint64_t copies) {
    if (slot < 0 || slot >= mInputCount) return;
    EnterCriticalSection(&mCs);
    WorkItem item{};
    item.slot       = slot;
    item.fenceValue = fenceValue;
    item.copies     = copies;
    mQueue.push_back(item);
    ResetEvent(mIdleEvent);
    LeaveCriticalSection(&mCs);
    SetEvent(mWorkEvent);
}

void NvencEncoder::cancelSlot(int slot) {
    if (slot < 0 || slot >= mInputCount) return;
    EnterCriticalSection(&mCs);
    mFreeSlots.push_back(slot);
    LeaveCriticalSection(&mCs);
    SetEvent(mSlotEvent);
}

// Worker

DWORD WINAPI NvencEncoder::workerThreadProc(LPVOID param) {
    static_cast<NvencEncoder*>(param)->workerLoop();
    return 0;
}

void NvencEncoder::workerLoop() {
    while (true) {
        WorkItem item{};
        bool have = false;
        EnterCriticalSection(&mCs);
        if (!mQueue.empty()) {
            item = mQueue.front();
            mQueue.pop_front();
            mBusy = true;
            have  = true;
        } else {
            mBusy = false;
            SetEvent(mIdleEvent);
        }
        LeaveCriticalSection(&mCs);

        if (have) {
            if (!failed()) {
                if (!processItem(item.slot, item.fenceValue, item.copies)) {
                    mFramesDropped.fetch_add(item.copies, std::memory_order_relaxed);
                }
            } else {
                mFramesDropped.fetch_add(item.copies, std::memory_order_relaxed);
            }
            EnterCriticalSection(&mCs);
            mFreeSlots.push_back(item.slot);
            LeaveCriticalSection(&mCs);
            SetEvent(mSlotEvent);
            continue;
        }

        if (mStopping.load(std::memory_order_acquire)) break;
        WaitForSingleObject(mWorkEvent, 50);
    }
}

bool NvencEncoder::processItem(int slot, uint64_t fenceValue, uint64_t copies) {
    auto& clk = VirtualClock::instance();
    const int64_t t0 = clk.realQpc();

    // GPU-side wait for the producer's copy into this shared slot (zero CPU stall).
    if (fenceValue > 0 && mFence && mCtx4) {
        mCtx4->Wait(mFence, fenceValue);
    }

    D3D11_VIDEO_PROCESSOR_STREAM stream{};
    stream.Enable        = TRUE;
    stream.pInputSurface = mInputViews[slot];
    HRESULT hr = mVideoCtx->VideoProcessorBlt(mVp, mNv12View, mFrameIdx, 1, &stream);
    if (FAILED(hr)) {
        setError("VideoProcessorBlt failed (hr=" + hrHex(hr) + ")");
        return false;
    }
    mCtx->Flush();

    for (uint64_t c = 0; c < copies; ++c) {
        if (!encodeOne(mFrameIdx == 0)) {
            mFramesDropped.fetch_add(copies - c - 1, std::memory_order_relaxed);
            return false;
        }
    }

    const int64_t t1   = clk.realQpc();
    const int64_t freq = clk.qpcFrequency();
    if (freq > 0 && t1 > t0) {
        mEncodeUsSum.fetch_add(static_cast<uint64_t>((t1 - t0) * 1000000 / freq), std::memory_order_relaxed);
        mEncodeCount.fetch_add(1, std::memory_order_relaxed);
    }
    return true;
}

bool NvencEncoder::encodeOne(bool forceIdr) {
    NV_ENC_MAP_INPUT_RESOURCE map{};
    map.version            = NV_ENC_MAP_INPUT_RESOURCE_VER;
    map.registeredResource = mRegisteredNv12;
    NVENCSTATUS st = mFn->nvEncMapInputResource(mEncoder, &map);
    if (st != NV_ENC_SUCCESS || !map.mappedResource) {
        setError("nvEncMapInputResource failed (status=" + std::to_string(static_cast<int>(st)) + ")");
        return false;
    }

    NV_ENC_PIC_PARAMS pic{};
    pic.version         = NV_ENC_PIC_PARAMS_VER;
    pic.inputWidth      = static_cast<uint32_t>(mCfg.outWidth);
    pic.inputHeight     = static_cast<uint32_t>(mCfg.outHeight);
    pic.inputPitch      = 0;
    pic.inputBuffer     = map.mappedResource;
    pic.outputBitstream = mBitstream;
    pic.bufferFmt       = map.mappedBufferFmt;
    pic.pictureStruct   = NV_ENC_PIC_STRUCT_FRAME;
    pic.frameIdx        = mFrameIdx;
    pic.inputTimeStamp  = mFrameIdx;
    pic.inputDuration   = 1;
    pic.encodePicFlags  = forceIdr ? (NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS) : 0;
    st = mFn->nvEncEncodePicture(mEncoder, &pic);
    if (st != NV_ENC_SUCCESS) {
        mFn->nvEncUnmapInputResource(mEncoder, map.mappedResource);
        setError("nvEncEncodePicture failed (status=" + std::to_string(static_cast<int>(st)) + ")");
        return false;
    }

    NV_ENC_LOCK_BITSTREAM lock{};
    lock.version         = NV_ENC_LOCK_BITSTREAM_VER;
    lock.outputBitstream = mBitstream;
    lock.doNotWait       = 0;
    st = mFn->nvEncLockBitstream(mEncoder, &lock);
    if (st != NV_ENC_SUCCESS || !lock.bitstreamBufferPtr) {
        mFn->nvEncUnmapInputResource(mEncoder, map.mappedResource);
        setError("nvEncLockBitstream failed (status=" + std::to_string(static_cast<int>(st)) + ")");
        return false;
    }

    std::string err;
    const bool wrote = mMux.writePacket(static_cast<const uint8_t*>(lock.bitstreamBufferPtr),
                                        static_cast<size_t>(lock.bitstreamSizeInBytes), err);
    mFn->nvEncUnlockBitstream(mEncoder, mBitstream);
    mFn->nvEncUnmapInputResource(mEncoder, map.mappedResource);
    ++mFrameIdx;
    if (!wrote) {
        setError(err);
        return false;
    }
    mFramesEncoded.fetch_add(1, std::memory_order_acq_rel);
    return true;
}

// Finish / teardown

FfmpegStopResult NvencEncoder::finish(DWORD timeoutMs, bool releaseDevice) {
    FfmpegStopResult res{};
    if (mFinished) {
        res.outputPath = mCfg.outputPath;
        res.codecUsed  = mCfg.codec;
        return res;
    }
    mFinished = true;

    // 1. Drain every submitted frame (worker waits GPU fence -> VP blit -> NVENC -> mux write).
    if (mThread && mIdleEvent) {
        const uint64_t deadline = VirtualClock::instance().realTick64() + timeoutMs;
        while (true) {
            EnterCriticalSection(&mCs);
            const bool idle = mQueue.empty() && !mBusy;
            LeaveCriticalSection(&mCs);
            if (idle) break;
            const uint64_t now = VirtualClock::instance().realTick64();
            if (now >= deadline) {
                setError("Timed out draining NVENC zero-copy queue");
                break;
            }
            WaitForSingleObject(mIdleEvent, static_cast<DWORD>(std::min<uint64_t>(deadline - now, 50)));
        }
    }

    // 2. Stop worker thread.
    mStopping.store(true, std::memory_order_release);
    if (mWorkEvent) SetEvent(mWorkEvent);
    if (mSlotEvent) SetEvent(mSlotEvent);
    if (mThread) {
        if (WaitForSingleObject(mThread, 5000) != WAIT_OBJECT_0) {
            mMux.abortForShutdown();
            CancelSynchronousIo(mThread);
            WaitForSingleObject(mThread, 3000);
        }
        CloseHandle(mThread);
        mThread = nullptr;
    }

    // 3. EOS flush (no B-frames => nothing pending, but keeps the session state machine clean).
    if (mFn && mEncoder) {
        NV_ENC_PIC_PARAMS eos{};
        eos.version        = NV_ENC_PIC_PARAMS_VER;
        eos.encodePicFlags = NV_ENC_PIC_FLAG_EOS;
        mFn->nvEncEncodePicture(mEncoder, &eos);
    }

    // 4. Finalize MP4.
    res = mMux.stop(timeoutMs);
    res.codecUsed = mCfg.codec;
    if (failed()) {
        const std::string e = lastError();
        if (!e.empty()) {
            res.ok    = false;
            res.error = res.error.empty() ? e : (e + "; " + res.error);
        }
    }

    releaseAll(releaseDevice);
    return res;
}

void NvencEncoder::releaseAll(bool releaseDevice) {
    if (mFn && mEncoder) {
        if (mBitstream) {
            mFn->nvEncDestroyBitstreamBuffer(mEncoder, mBitstream);
            mBitstream = nullptr;
        }
        if (mRegisteredNv12) {
            mFn->nvEncUnregisterResource(mEncoder, mRegisteredNv12);
            mRegisteredNv12 = nullptr;
        }
        mFn->nvEncDestroyEncoder(mEncoder);
        mEncoder = nullptr;
    }
    delete mFn;
    mFn = nullptr;

    for (int i = 0; i < kInputSlots; ++i) {
        safeRelease(mInputViews[i]);
    }
    safeRelease(mNv12View);
    safeRelease(mVp);
    safeRelease(mVpEnum);
    safeRelease(mNv12);
    safeRelease(mFence);
    if (releaseDevice) {
        for (int i = 0; i < kInputSlots; ++i) {
            safeRelease(mInputs[i]);
        }
        safeRelease(mVideoCtx);
        safeRelease(mVideoDevice);
        safeRelease(mCtx4);
        if (mCtx) {
            mCtx->ClearState();
            mCtx->Flush();
        }
        safeRelease(mCtx);
        safeRelease(mDevice);
    }
    mInputCount = 0;

    if (mNvencMod) {
        FreeLibrary(mNvencMod);
        mNvencMod = nullptr;
    }
    // d3d11.dll / dxgi.dll stay loaded for the process lifetime (the game already depends on them).
    mD3d11Mod = nullptr;
    mDxgiMod  = nullptr;
}

} // namespace nemc_cinema::hook
