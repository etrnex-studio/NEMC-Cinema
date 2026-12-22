#include "fmod_capture.hpp"

#include <MinHook.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

namespace nemc_cinema::hook {

namespace {

// ---------------------------------------------------------------------------
// Exact FMOD 1.09.04 Win64 C ABI definitions (verified against fmod64.dll)
//   sizeof(FMOD_DSP_DESCRIPTION) == 0xD8 (216 bytes)
//   offsetof(FMOD_DSP_DESCRIPTION, numparameters) == 0x60 (96 bytes)
// ---------------------------------------------------------------------------
using FMOD_RESULT = int;
constexpr FMOD_RESULT kFmodOk = 0;

constexpr unsigned int kFmodPluginSdkVersion109 = 109;
constexpr int          kFmodChannelControlDspHead = -1;

// FMOD 1.09 FMOD_OUTPUTTYPE enum
constexpr int kFmodOutputAutodetect  = 0;
constexpr int kFmodOutputUnknown     = 1;
constexpr int kFmodOutputNoSound     = 2;
constexpr int kFmodOutputWavWriter   = 3;
constexpr int kFmodOutputNoSoundNrt  = 4;
constexpr int kFmodOutputWavWriterNrt = 5;
constexpr int kFmodOutputDSound      = 6;
constexpr int kFmodOutputWinMM       = 7;
constexpr int kFmodOutputWasapi      = 8;
constexpr int kFmodOutputAsio        = 9;

const char* outputTypeName(int t) {
    switch (t) {
    case kFmodOutputAutodetect:   return "AUTODETECT";
    case kFmodOutputUnknown:      return "UNKNOWN";
    case kFmodOutputNoSound:      return "NOSOUND";
    case kFmodOutputWavWriter:    return "WAVWRITER";
    case kFmodOutputNoSoundNrt:   return "NOSOUND_NRT";
    case kFmodOutputWavWriterNrt: return "WAVWRITER_NRT";
    case kFmodOutputDSound:       return "DSOUND";
    case kFmodOutputWinMM:        return "WINMM";
    case kFmodOutputWasapi:       return "WASAPI";
    case kFmodOutputAsio:         return "ASIO";
    default:                      return "OTHER";
    }
}

struct FMOD_SYSTEM;
struct FMOD_CHANNELGROUP;
struct FMOD_DSP;
struct FMOD_DSP_STATE;

using FMOD_DSP_READ_CALLBACK = FMOD_RESULT(__stdcall*)(
    FMOD_DSP_STATE* dsp_state,
    float*          inbuffer,
    float*          outbuffer,
    unsigned int    length,
    int             inchannels,
    int*            outchannels
);

struct FMOD_DSP_DESCRIPTION_109 {
    unsigned int           pluginsdkversion;   // 0x00
    char                   name[32];           // 0x04
    unsigned int           version;            // 0x24
    int                    numinputbuffers;    // 0x28
    int                    numoutputbuffers;   // 0x2C
    void*                  create;             // 0x30
    void*                  release;            // 0x38
    void*                  reset;              // 0x40
    FMOD_DSP_READ_CALLBACK read;               // 0x48
    void*                  process;            // 0x50
    void*                  setposition;        // 0x58
    int                    numparameters;      // 0x60
    int                    _pad64;             // 0x64
    void**                 paramdesc;          // 0x68
    void*                  setparameterfloat;  // 0x70
    void*                  setparameterint;    // 0x78
    void*                  setparameterbool;   // 0x80
    void*                  setparameterdata;   // 0x88
    void*                  getparameterfloat;  // 0x90
    void*                  getparameterint;    // 0x98
    void*                  getparameterbool;   // 0xA0
    void*                  getparameterdata;   // 0xA8
    void*                  shouldiprocess;     // 0xB0
    void*                  userdata;           // 0xB8
    void*                  sys_register;       // 0xC0
    void*                  sys_deregister;     // 0xC8
    void*                  sys_mix;            // 0xD0
};

static_assert(offsetof(FMOD_DSP_DESCRIPTION_109, numinputbuffers) == 0x28, "numinputbuffers offset");
static_assert(offsetof(FMOD_DSP_DESCRIPTION_109, read) == 0x48, "read offset");
static_assert(offsetof(FMOD_DSP_DESCRIPTION_109, process) == 0x50, "process offset");
static_assert(offsetof(FMOD_DSP_DESCRIPTION_109, numparameters) == 0x60, "numparameters offset");
static_assert(sizeof(FMOD_DSP_DESCRIPTION_109) == 0xD8, "FMOD_DSP_DESCRIPTION_109 size must be 0xD8");

// Exported FMOD C API function signatures (identical x64 ABI to C++ methods)
using PFN_System_Update               = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys);
using PFN_System_GetVersion           = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, unsigned int* version);
using PFN_System_GetOutput            = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, int* output);
using PFN_System_SetOutput            = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, int output);
using PFN_System_GetSoftwareFormat    = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, int* samplerate, int* speakermode, int* numrawspeakers);
using PFN_System_GetDSPBufferSize     = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, unsigned int* bufferlength, int* numbuffers);
using PFN_System_GetMasterChannelGroup = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, FMOD_CHANNELGROUP** channelgroup);
using PFN_System_CreateDSP            = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys, const FMOD_DSP_DESCRIPTION_109* description, FMOD_DSP** dsp);
using PFN_System_LockDSP              = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys);
using PFN_System_UnlockDSP            = FMOD_RESULT(__stdcall*)(FMOD_SYSTEM* sys);
using PFN_ChannelGroup_AddDSP         = FMOD_RESULT(__stdcall*)(FMOD_CHANNELGROUP* cg, int index, FMOD_DSP* dsp);
using PFN_ChannelGroup_RemoveDSP      = FMOD_RESULT(__stdcall*)(FMOD_CHANNELGROUP* cg, FMOD_DSP* dsp);
using PFN_DSP_Release                 = FMOD_RESULT(__stdcall*)(FMOD_DSP* dsp);

struct FmodApi {
    HMODULE                            module               = nullptr;
    void*                              targetCppUpdate      = nullptr;
    PFN_System_Update                  origCppUpdate        = nullptr;
    PFN_System_GetVersion              getVersion           = nullptr;
    PFN_System_GetOutput               getOutput            = nullptr;
    PFN_System_SetOutput               setOutput            = nullptr;
    PFN_System_GetSoftwareFormat       getSoftwareFormat    = nullptr;
    PFN_System_GetDSPBufferSize        getDSPBufferSize     = nullptr;
    PFN_System_GetMasterChannelGroup   getMasterChannelGroup = nullptr;
    PFN_System_CreateDSP               createDSP            = nullptr;
    PFN_System_LockDSP                 lockDSP              = nullptr;
    PFN_System_UnlockDSP               unlockDSP            = nullptr;
    PFN_ChannelGroup_AddDSP            channelGroupAddDSP   = nullptr;
    PFN_ChannelGroup_RemoveDSP         channelGroupRemoveDSP = nullptr;
    PFN_DSP_Release                    dspRelease           = nullptr;

    bool resolved() const {
        return module && targetCppUpdate && getVersion && getOutput && setOutput &&
               getSoftwareFormat && getDSPBufferSize && getMasterChannelGroup &&
               createDSP && channelGroupAddDSP && channelGroupRemoveDSP && dspRelease;
    }
};

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring w(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), &w[0], needed);
    return w;
}

void ensureParentDir(const std::wstring& path) {
    size_t pos = path.find_last_of(L"\\/");
    if (pos == std::wstring::npos) return;
    std::wstring dir = path.substr(0, pos);
    for (size_t i = 0; i < dir.size(); ++i) {
        if (dir[i] == L'\\' || dir[i] == L'/') {
            if (i == 2 && dir[1] == L':') continue;
            std::wstring sub = dir.substr(0, i);
            if (!sub.empty()) CreateDirectoryW(sub.c_str(), nullptr);
        }
    }
    CreateDirectoryW(dir.c_str(), nullptr);
}

#pragma pack(push, 1)
struct WavHeader {
    char     riff[4];
    uint32_t riffSize;
    char     wave[4];
    char     fmt[4];
    uint32_t fmtSize;
    uint16_t audioFormat;
    uint16_t numChannels;
    uint32_t sampleRate;
    uint32_t byteRate;
    uint16_t blockAlign;
    uint16_t bitsPerSample;
    char     data[4];
    uint32_t dataSize;
};
#pragma pack(pop)

WavHeader makeWavHeader(uint32_t sampleRate, uint16_t channels, uint16_t bitsPerSample, uint32_t dataBytes) {
    WavHeader h{};
    std::memcpy(h.riff, "RIFF", 4);
    h.riffSize      = 36u + dataBytes;
    std::memcpy(h.wave, "WAVE", 4);
    std::memcpy(h.fmt, "fmt ", 4);
    h.fmtSize       = 16u;
    h.audioFormat   = 1u; // PCM
    h.numChannels   = channels;
    h.sampleRate    = sampleRate;
    h.bitsPerSample = bitsPerSample;
    h.blockAlign    = static_cast<uint16_t>(channels * (bitsPerSample / 8u));
    h.byteRate      = sampleRate * h.blockAlign;
    std::memcpy(h.data, "data", 4);
    h.dataSize      = dataBytes;
    return h;
}

inline int16_t floatToPcm16(float v) noexcept {
    if (v > 1.0f) v = 1.0f;
    else if (v < -1.0f) v = -1.0f;
    const float scaled = v * 32767.0f;
    return static_cast<int16_t>(scaled >= 0.0f ? (scaled + 0.5f) : (scaled - 0.5f));
}

double linearToDb(double lin) noexcept {
    if (lin <= 1e-5) return -96.0;
    const double db = 20.0 * std::log10(lin);
    return (db < -96.0) ? -96.0 : db;
}

// Single-Producer Single-Consumer lock-free ring buffer of int16 stereo PCM samples.
// Capacity must be power of two (samples, i.e., 2 int16s per stereo frame).
class SpscPcmRing {
public:
    static constexpr size_t kCapacitySamples = 1u << 20; // 1,048,576 int16 samples (~10.9s @ 48kHz stereo)
    static constexpr size_t kMask            = kCapacitySamples - 1u;

    SpscPcmRing() : mBuf(kCapacitySamples, 0) {}

    void reset() noexcept {
        mWrite.store(0, std::memory_order_relaxed);
        mRead.store(0, std::memory_order_relaxed);
    }

    size_t availableRead() const noexcept {
        const size_t w = mWrite.load(std::memory_order_acquire);
        const size_t r = mRead.load(std::memory_order_relaxed);
        return w - r;
    }

    size_t availableWrite() const noexcept {
        const size_t w = mWrite.load(std::memory_order_relaxed);
        const size_t r = mRead.load(std::memory_order_acquire);
        return kCapacitySamples - (w - r);
    }

    size_t push(const int16_t* src, size_t count) noexcept {
        const size_t w = mWrite.load(std::memory_order_relaxed);
        const size_t r = mRead.load(std::memory_order_acquire);
        const size_t freeSpace = kCapacitySamples - (w - r);
        const size_t n = (count < freeSpace) ? count : freeSpace;
        if (n == 0) return 0;

        const size_t idx = w & kMask;
        const size_t first = std::min(n, kCapacitySamples - idx);
        std::memcpy(mBuf.data() + idx, src, first * sizeof(int16_t));
        if (n > first) {
            std::memcpy(mBuf.data(), src + first, (n - first) * sizeof(int16_t));
        }
        mWrite.store(w + n, std::memory_order_release);
        return n;
    }

    size_t pop(int16_t* dst, size_t maxCount) noexcept {
        const size_t r = mRead.load(std::memory_order_relaxed);
        const size_t w = mWrite.load(std::memory_order_acquire);
        const size_t avail = w - r;
        const size_t n = (maxCount < avail) ? maxCount : avail;
        if (n == 0) return 0;

        const size_t idx = r & kMask;
        const size_t first = std::min(n, kCapacitySamples - idx);
        std::memcpy(dst, mBuf.data() + idx, first * sizeof(int16_t));
        if (n > first) {
            std::memcpy(dst + first, mBuf.data(), (n - first) * sizeof(int16_t));
        }
        mRead.store(r + n, std::memory_order_release);
        return n;
    }

private:
    std::vector<int16_t>  mBuf;
    std::atomic<size_t>   mWrite{0};
    std::atomic<size_t>   mRead{0};
};

} // namespace

struct FmodCaptureImpl {
    CRITICAL_SECTION ctrlCs{};     // Serializes start/stop/probe from PipeServer
    CRITICAL_SECTION updateCs{};   // Serializes direct FMOD::System calls vs hooked update
    CRITICAL_SECTION statsCs{};    // Protects stats & snapshot strings

    FmodApi            api{};
    bool               hookInstalled = false;
    std::atomic<uint64_t> updateCalls{0};
    std::atomic<uint32_t> updateThreadId{0};

    // Pending command marshaled onto Minecraft's own FMOD thread during hookedSystemUpdate
    enum class PendingCmd { None = 0, Start = 1, Stop = 2 };
    std::atomic<int>   pendingCmd{0};
    HANDLE             cmdDoneEvent = nullptr;
    FmodCaptureConfig  pendingCfg{};
    bool               cmdResultOk = false;
    std::string        cmdResultErr;

    // Active recording state (owned by FMOD thread for DSP attach/detach, writer thread for file I/O)
    std::atomic<bool>  dspTapActive{false};
    std::atomic<bool>  nrtActive{false};
    FMOD_SYSTEM*       activeSystem       = nullptr;
    FMOD_CHANNELGROUP* activeMasterCg     = nullptr;
    FMOD_DSP*          activeDsp          = nullptr;
    int                savedOutputType    = -1;
    int                sampleRate         = 48000;
    int                channels           = 2;
    uint32_t           dspBufferLen       = 1024;
    std::string        outputPath;
    std::string        captureMode        = "idle";
    std::string        lastError;

    // NRT fractional-sample pacing (credited from DxgiCapture onVideoFrameStepped, consumed in hookedSystemUpdate)
    // Stored in fixed-point 1/1000th sample units for lock-free atomic precision.
    std::atomic<int64_t>  nrtSampleDebtMilli{0};
    std::atomic<uint64_t> nrtMixCalls{0};
    std::atomic<uint64_t> nrtSkippedCalls{0};

    // SPSC ring buffer & background WAV writer
    SpscPcmRing        ring{};
    HANDLE             dataEvent    = nullptr;
    HANDLE             writerStop   = nullptr;
    HANDLE             writerThread = nullptr;
    HANDLE             wavFile      = INVALID_HANDLE_VALUE;
    std::atomic<uint64_t> framesWritten{0};
    std::atomic<uint64_t> bytesWritten{0};
    std::atomic<uint64_t> ringDroppedFrames{0};

    // Audio level telemetry (updated by writer thread)
    double             peakLinear   = 0.0;
    double             sumSq        = 0.0;
    uint64_t           sampleCount  = 0;

    // Scratch buffer used ONLY inside DSP read callback (single FMOD mixer thread)
    std::vector<int16_t> dspScratch;

    // Last completed summary snapshot
    AudioCaptureStatus lastSnapshot{};

    FmodCaptureImpl() {
        InitializeCriticalSection(&ctrlCs);
        InitializeCriticalSection(&updateCs);
        InitializeCriticalSection(&statsCs);
        cmdDoneEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        dataEvent    = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        writerStop   = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        dspScratch.reserve(8192);
    }

    ~FmodCaptureImpl() {
        if (cmdDoneEvent) CloseHandle(cmdDoneEvent);
        if (dataEvent)    CloseHandle(dataEvent);
        if (writerStop)   CloseHandle(writerStop);
        DeleteCriticalSection(&statsCs);
        DeleteCriticalSection(&updateCs);
        DeleteCriticalSection(&ctrlCs);
    }
};

namespace {

FmodCaptureImpl* gImpl = nullptr;

FMOD_RESULT __stdcall fmodDspReadCallback(
    FMOD_DSP_STATE* /*dsp_state*/,
    float*       inbuffer,
    float*       outbuffer,
    unsigned int length,
    int          inchannels,
    int*         outchannels
) {
    // 1. Always pass audio through unmodified first (read-only tap).
    if (outchannels) {
        *outchannels = inchannels;
    }
    if (inbuffer && outbuffer && inbuffer != outbuffer && length > 0 && inchannels > 0) {
        std::memcpy(outbuffer, inbuffer, static_cast<size_t>(length) * static_cast<size_t>(inchannels) * sizeof(float));
    }

    auto* impl = gImpl;
    if (!impl || !impl->dspTapActive.load(std::memory_order_acquire) || !inbuffer || length == 0 || inchannels <= 0) {
        return kFmodOk;
    }

    // 2. Convert float32 interleaved PCM (any channel count -> stereo int16) into scratch buffer.
    const size_t stereoSamples = static_cast<size_t>(length) * 2u;
    if (impl->dspScratch.size() < stereoSamples) {
        impl->dspScratch.resize(stereoSamples);
    }
    int16_t* dst = impl->dspScratch.data();

    if (inchannels == 2) {
        for (size_t i = 0; i < stereoSamples; ++i) {
            dst[i] = floatToPcm16(inbuffer[i]);
        }
    } else if (inchannels == 1) {
        for (unsigned int f = 0; f < length; ++f) {
            const int16_t s = floatToPcm16(inbuffer[f]);
            dst[f * 2u]     = s;
            dst[f * 2u + 1] = s;
        }
    } else if (inchannels == 4) {
        // FMOD SPEAKERMODE_QUAD order: FL, FR, RL, RR
        for (unsigned int f = 0; f < length; ++f) {
            const float* frame = inbuffer + static_cast<size_t>(f) * 4u;
            const float l = frame[0] + frame[2] * 0.70710678f;
            const float r = frame[1] + frame[3] * 0.70710678f;
            dst[f * 2u]     = floatToPcm16(l);
            dst[f * 2u + 1] = floatToPcm16(r);
        }
    } else {
        // Full ITU-R BS.775 downmix for 5.1 / 7.1 surround (FMOD speaker order: FL, FR, C, LFE, SL, SR, BL, BR).
        // Prevents rear-hemisphere audio loss when orbiting/turning away from 3D sound sources.
        for (unsigned int f = 0; f < length; ++f) {
            const float* frame = inbuffer + static_cast<size_t>(f) * static_cast<size_t>(inchannels);
            float l = frame[0];
            float r = frame[1];
            if (inchannels >= 3) {
                const float c = frame[2] * 0.70710678f;
                l += c;
                r += c;
            }
            if (inchannels >= 4) {
                const float lfe = frame[3] * 0.35355339f;
                l += lfe;
                r += lfe;
            }
            if (inchannels >= 6) {
                l += frame[4] * 0.70710678f;
                r += frame[5] * 0.70710678f;
            }
            if (inchannels >= 8) {
                l += frame[6] * 0.70710678f;
                r += frame[7] * 0.70710678f;
            }
            dst[f * 2u]     = floatToPcm16(l);
            dst[f * 2u + 1] = floatToPcm16(r);
        }
    }

    const size_t pushed = impl->ring.push(dst, stereoSamples);
    if (pushed < stereoSamples) {
        impl->ringDroppedFrames.fetch_add((stereoSamples - pushed) / 2u, std::memory_order_relaxed);
    }
    if (impl->dataEvent) {
        SetEvent(impl->dataEvent);
    }
    return kFmodOk;
}

DWORD WINAPI wavWriterThreadProc(LPVOID param) {
    auto* impl = static_cast<FmodCaptureImpl*>(param);
    std::vector<int16_t> chunk(16384); // 8192 stereo frames per drain

    auto drainRing = [&]() {
        while (true) {
            const size_t got = impl->ring.pop(chunk.data(), chunk.size());
            if (got == 0) break;

            const DWORD bytes = static_cast<DWORD>(got * sizeof(int16_t));
            DWORD written = 0;
            BOOL writeOk = FALSE;
            if (impl->wavFile != INVALID_HANDLE_VALUE) {
                writeOk = WriteFile(impl->wavFile, chunk.data(), bytes, &written, nullptr);
                if (!writeOk || written < bytes) {
                    const DWORD errCode = writeOk ? ERROR_WRITE_FAULT : GetLastError();
                    EnterCriticalSection(&impl->statsCs);
                    if (impl->lastError.empty()) {
                        impl->lastError = "WAV WriteFile failed (err=" + std::to_string(errCode) + ")";
                    }
                    LeaveCriticalSection(&impl->statsCs);
                }
            }

            const size_t writtenSamples = static_cast<size_t>(written) / sizeof(int16_t);
            double localPeak = 0.0;
            double localSumSq = 0.0;
            for (size_t i = 0; i < writtenSamples; ++i) {
                const double norm = static_cast<double>(chunk[i]) / 32768.0;
                const double a = norm < 0.0 ? -norm : norm;
                if (a > localPeak) localPeak = a;
                localSumSq += norm * norm;
            }

            impl->framesWritten.fetch_add(written / 4u, std::memory_order_relaxed);
            impl->bytesWritten.fetch_add(written, std::memory_order_relaxed);

            EnterCriticalSection(&impl->statsCs);
            if (localPeak > impl->peakLinear) impl->peakLinear = localPeak;
            impl->sumSq += localSumSq;
            impl->sampleCount += writtenSamples;
            LeaveCriticalSection(&impl->statsCs);
        }
    };

    HANDLE waits[2] = {impl->dataEvent, impl->writerStop};
    while (true) {
        const DWORD wr = WaitForMultipleObjects(2, waits, FALSE, 50);
        drainRing();
        if (wr == WAIT_OBJECT_0 + 1) {
            // One final drain after stop event so nothing remains in ring.
            drainRing();
            break;
        }
    }
    return 0;
}

bool executeStartOnFmodThread(FmodCaptureImpl* impl, FMOD_SYSTEM* sys) {
    const auto& cfg = impl->pendingCfg;
    impl->cmdResultOk = false;
    impl->cmdResultErr.clear();

    if (!sys || !impl->api.resolved()) {
        impl->cmdResultErr = "FMOD system or API symbols unavailable";
        return false;
    }

    int sr = 48000, spkMode = 0, rawSpk = 0;
    if (impl->api.getSoftwareFormat(sys, &sr, &spkMode, &rawSpk) == kFmodOk && sr > 0) {
        impl->sampleRate = sr;
    } else {
        impl->sampleRate = 48000;
    }
    impl->channels = 2;

    unsigned int bufLen = 1024;
    int numBufs = 4;
    if (impl->api.getDSPBufferSize(sys, &bufLen, &numBufs) == kFmodOk && bufLen > 0) {
        impl->dspBufferLen = bufLen;
    } else {
        impl->dspBufferLen = 1024;
    }

    int curOut = -1;
    if (impl->api.getOutput(sys, &curOut) != kFmodOk) {
        curOut = kFmodOutputWasapi;
    }
    impl->savedOutputType = curOut;

    // Open & prepare WAV file before attaching DSP so the very first block is captured cleanly.
    const std::wstring wPath = utf8ToWide(cfg.outputPath);
    if (wPath.empty()) {
        impl->cmdResultErr = "outputPath is empty";
        return false;
    }
    ensureParentDir(wPath);

    HANDLE hf = CreateFileW(wPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                            CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hf == INVALID_HANDLE_VALUE) {
        impl->cmdResultErr = "Failed to open WAV output file (err=" + std::to_string(GetLastError()) + ")";
        return false;
    }

    WavHeader hdr = makeWavHeader(static_cast<uint32_t>(impl->sampleRate), 2, 16, 0);
    DWORD hdrWritten = 0;
    if (!WriteFile(hf, &hdr, sizeof(hdr), &hdrWritten, nullptr) || hdrWritten != sizeof(hdr)) {
        CloseHandle(hf);
        impl->cmdResultErr = "Failed to write WAV header";
        return false;
    }

    // Create read-only Master DSP tap
    FMOD_DSP_DESCRIPTION_109 desc{};
    desc.pluginsdkversion = kFmodPluginSdkVersion109;
    static constexpr char kDspName[] = "NEMC Cinema Audio Tap";
    static_assert(sizeof(kDspName) <= sizeof(desc.name), "DSP name too long");
    std::memcpy(desc.name, kDspName, sizeof(kDspName));
    desc.version          = 0x00010000;
    desc.numinputbuffers  = 1;
    desc.numoutputbuffers = 1;
    desc.read             = &fmodDspReadCallback;

    FMOD_DSP* dsp = nullptr;
    FMOD_RESULT r = impl->api.createDSP(sys, &desc, &dsp);
    if (r != kFmodOk || !dsp) {
        CloseHandle(hf);
        impl->cmdResultErr = "FMOD_System_CreateDSP failed (FMOD_RESULT=" + std::to_string(r) + ")";
        return false;
    }

    FMOD_CHANNELGROUP* masterCg = nullptr;
    r = impl->api.getMasterChannelGroup(sys, &masterCg);
    if (r != kFmodOk || !masterCg) {
        impl->api.dspRelease(dsp);
        CloseHandle(hf);
        impl->cmdResultErr = "FMOD_System_GetMasterChannelGroup failed (FMOD_RESULT=" + std::to_string(r) + ")";
        return false;
    }

    // Reset ring, counters, and start WAV writer thread BEFORE attaching DSP
    impl->ring.reset();
    impl->framesWritten.store(0, std::memory_order_relaxed);
    impl->bytesWritten.store(0, std::memory_order_relaxed);
    impl->ringDroppedFrames.store(0, std::memory_order_relaxed);
    impl->nrtSampleDebtMilli.store(0, std::memory_order_relaxed);
    impl->nrtMixCalls.store(0, std::memory_order_relaxed);
    impl->nrtSkippedCalls.store(0, std::memory_order_relaxed);
    EnterCriticalSection(&impl->statsCs);
    impl->peakLinear  = 0.0;
    impl->sumSq       = 0.0;
    impl->sampleCount = 0;
    impl->outputPath  = cfg.outputPath;
    impl->lastError.clear();
    LeaveCriticalSection(&impl->statsCs);

    impl->wavFile = hf;
    ResetEvent(impl->writerStop);
    ResetEvent(impl->dataEvent);
    impl->writerThread = CreateThread(nullptr, 0, &wavWriterThreadProc, impl, 0, nullptr);
    if (!impl->writerThread) {
        impl->api.dspRelease(dsp);
        CloseHandle(hf);
        impl->wavFile = INVALID_HANDLE_VALUE;
        impl->cmdResultErr = "Failed to start WAV writer thread";
        return false;
    }

    // Attach DSP at Master ChannelGroup HEAD (post-fader, pre-output)
    r = impl->api.channelGroupAddDSP(masterCg, kFmodChannelControlDspHead, dsp);
    if (r != kFmodOk) {
        SetEvent(impl->writerStop);
        WaitForSingleObject(impl->writerThread, 2000);
        CloseHandle(impl->writerThread);
        impl->writerThread = nullptr;
        impl->api.dspRelease(dsp);
        CloseHandle(hf);
        impl->wavFile = INVALID_HANDLE_VALUE;
        impl->cmdResultErr = "FMOD_ChannelGroup_AddDSP failed (FMOD_RESULT=" + std::to_string(r) + ")";
        return false;
    }

    impl->activeSystem   = sys;
    impl->activeMasterCg = masterCg;
    impl->activeDsp      = dsp;

    // Optional NRT Lockstep hot-switch (WASAPI -> NOSOUND_NRT)
    bool nrtEnabled = false;
    if (cfg.nrtLockstep) {
        FMOD_RESULT srOut = impl->api.setOutput(sys, kFmodOutputNoSoundNrt);
        if (srOut == kFmodOk) {
            nrtEnabled = true;
        } else {
            // Roll back cleanly and report exact FMOD_RESULT so caller sees why NRT failed
            impl->api.channelGroupRemoveDSP(masterCg, dsp);
            impl->api.dspRelease(dsp);
            impl->activeDsp = nullptr;
            impl->activeMasterCg = nullptr;
            impl->activeSystem = nullptr;
            SetEvent(impl->writerStop);
            WaitForSingleObject(impl->writerThread, 2000);
            CloseHandle(impl->writerThread);
            impl->writerThread = nullptr;
            CloseHandle(hf);
            impl->wavFile = INVALID_HANDLE_VALUE;
            impl->cmdResultErr = "FMOD_System_SetOutput(NOSOUND_NRT) failed (FMOD_RESULT=" + std::to_string(srOut) + ")";
            return false;
        }
    }

    EnterCriticalSection(&impl->statsCs);
    impl->captureMode = nrtEnabled ? "fmod_nrt" : "fmod_dsp";
    LeaveCriticalSection(&impl->statsCs);

    impl->nrtActive.store(nrtEnabled, std::memory_order_release);
    impl->dspTapActive.store(true, std::memory_order_release);
    impl->cmdResultOk = true;
    return true;
}

void executeStopOnFmodThread(FmodCaptureImpl* impl, FMOD_SYSTEM* sys) {
    // 1. If NRT was active, drain any final pending whole DSP blocks BEFORE stopping tap.
    if (impl->nrtActive.load(std::memory_order_acquire) && sys && impl->api.origCppUpdate) {
        const int64_t blockMilli = static_cast<int64_t>(impl->dspBufferLen) * 1000LL;
        int guard = 0;
        while (blockMilli > 0 && impl->nrtSampleDebtMilli.load(std::memory_order_acquire) >= blockMilli && guard < 32) {
            impl->nrtSampleDebtMilli.fetch_sub(blockMilli, std::memory_order_acq_rel);
            impl->api.origCppUpdate(sys);
            impl->nrtMixCalls.fetch_add(1, std::memory_order_relaxed);
            ++guard;
        }
        // Round final sub-block remainder (>= half DSP block) so A/V duration delta stays within +-10.6ms.
        if (blockMilli > 0 && impl->nrtSampleDebtMilli.load(std::memory_order_acquire) >= (blockMilli / 2)) {
            impl->nrtSampleDebtMilli.store(0, std::memory_order_release);
            impl->api.origCppUpdate(sys);
            impl->nrtMixCalls.fetch_add(1, std::memory_order_relaxed);
        }
    }

    // 2. Disable tap first so DSP callback becomes a pure memcpy immediately.
    impl->dspTapActive.store(false, std::memory_order_release);
    const bool wasNrt = impl->nrtActive.exchange(false, std::memory_order_acq_rel);

    // 3. Remove & release DSP cleanly.
    if (impl->activeMasterCg && impl->activeDsp && impl->api.resolved()) {
        if (impl->api.lockDSP && impl->activeSystem) impl->api.lockDSP(impl->activeSystem);
        impl->api.channelGroupRemoveDSP(impl->activeMasterCg, impl->activeDsp);
        if (impl->api.unlockDSP && impl->activeSystem) impl->api.unlockDSP(impl->activeSystem);
        impl->api.dspRelease(impl->activeDsp);
    }
    impl->activeDsp      = nullptr;
    impl->activeMasterCg = nullptr;

    // 4. Restore original FMOD output driver (e.g., WASAPI) if we switched to NOSOUND_NRT.
    if (wasNrt && impl->activeSystem && impl->savedOutputType >= 0 && impl->api.setOutput) {
        const FMOD_RESULT r = impl->api.setOutput(impl->activeSystem, impl->savedOutputType);
        if (r != kFmodOk) {
            EnterCriticalSection(&impl->statsCs);
            impl->lastError = "Restore FMOD_System_SetOutput(" + std::to_string(impl->savedOutputType) +
                              ") returned FMOD_RESULT=" + std::to_string(r);
            LeaveCriticalSection(&impl->statsCs);
        }
    }
    impl->activeSystem = nullptr;

    // 5. Drain & stop writer thread, then patch final WAV data/RIFF sizes.
    if (impl->writerThread) {
        SetEvent(impl->writerStop);
        SetEvent(impl->dataEvent);
        WaitForSingleObject(impl->writerThread, 5000);
        CloseHandle(impl->writerThread);
        impl->writerThread = nullptr;
    }

    if (impl->wavFile != INVALID_HANDLE_VALUE) {
        const uint64_t dataBytes64 = impl->bytesWritten.load(std::memory_order_acquire);
        const uint32_t dataBytes32 = (dataBytes64 > 0xFFFFFF00ULL) ? 0xFFFFFF00u : static_cast<uint32_t>(dataBytes64);
        WavHeader finalHdr = makeWavHeader(static_cast<uint32_t>(impl->sampleRate), 2, 16, dataBytes32);
        LARGE_INTEGER zero{};
        SetFilePointerEx(impl->wavFile, zero, nullptr, FILE_BEGIN);
        DWORD written = 0;
        WriteFile(impl->wavFile, &finalHdr, sizeof(finalHdr), &written, nullptr);
        FlushFileBuffers(impl->wavFile);
        CloseHandle(impl->wavFile);
        impl->wavFile = INVALID_HANDLE_VALUE;
    }

    impl->cmdResultOk = true;
}

FMOD_RESULT __stdcall hookedSystemUpdate(FMOD_SYSTEM* sys) {
    auto* impl = gImpl;
    if (!impl || !impl->api.origCppUpdate) {
        return kFmodOk;
    }

    // Record live FMOD::System* pointer and telemetry (lock-free hot path!)
    if (sys) {
        // Store pointer on singleton via public pointer? Keep inside impl + atomic on FmodCapture
        FmodCapture::instance(); // ensure singleton initialized
    }
    impl->updateCalls.fetch_add(1, std::memory_order_relaxed);
    impl->updateThreadId.store(GetCurrentThreadId(), std::memory_order_relaxed);

    // Check if there is a marshaled Start or Stop command waiting for the FMOD thread.
    const int cmd = impl->pendingCmd.load(std::memory_order_acquire);
    if (cmd != 0 && sys) {
        EnterCriticalSection(&impl->updateCs);
        const int taken = impl->pendingCmd.exchange(0, std::memory_order_acq_rel);
        if (taken == static_cast<int>(FmodCaptureImpl::PendingCmd::Start)) {
            executeStartOnFmodThread(impl, sys);
            if (impl->cmdDoneEvent) SetEvent(impl->cmdDoneEvent);
        } else if (taken == static_cast<int>(FmodCaptureImpl::PendingCmd::Stop)) {
            executeStopOnFmodThread(impl, sys);
            if (impl->cmdDoneEvent) SetEvent(impl->cmdDoneEvent);
        }
        LeaveCriticalSection(&impl->updateCs);
    }

    // In NOSOUND_NRT lockstep mode, pace System::update strictly against credited video-frame samples!
    if (impl->nrtActive.load(std::memory_order_acquire) && sys) {
        EnterCriticalSection(&impl->updateCs);
        if (impl->nrtActive.load(std::memory_order_acquire)) {
            const int64_t blockMilli = static_cast<int64_t>(impl->dspBufferLen) * 1000LL;
            FMOD_RESULT lastRes = kFmodOk;
            int mixed = 0;
            // Cap burst per update call to 8 blocks (~170ms) so we never stall the game thread
            while (blockMilli > 0 && impl->nrtSampleDebtMilli.load(std::memory_order_acquire) >= blockMilli && mixed < 8) {
                impl->nrtSampleDebtMilli.fetch_sub(blockMilli, std::memory_order_acq_rel);
                lastRes = impl->api.origCppUpdate(sys);
                impl->nrtMixCalls.fetch_add(1, std::memory_order_relaxed);
                ++mixed;
            }
            if (mixed == 0) {
                impl->nrtSkippedCalls.fetch_add(1, std::memory_order_relaxed);
            }
            LeaveCriticalSection(&impl->updateCs);
            return lastRes;
        }
        LeaveCriticalSection(&impl->updateCs);
    }

    return impl->api.origCppUpdate(sys);
}

// Keep a tiny wrapper that also updates FmodCapture::mSystemPtr atomically without exposing internals.
std::atomic<FMOD_SYSTEM*> gCapturedSystem{nullptr};

FMOD_RESULT __stdcall hookedSystemUpdateEntry(FMOD_SYSTEM* sys) {
    if (sys) {
        gCapturedSystem.store(sys, std::memory_order_release);
    }
    return hookedSystemUpdate(sys);
}

} // namespace

FmodCapture& FmodCapture::instance() {
    static FmodCapture sInstance;
    return sInstance;
}

FmodCapture::FmodCapture() {
    mImpl = new FmodCaptureImpl();
    gImpl = mImpl;
}

bool FmodCapture::isSystemAvailable() const noexcept {
    return gCapturedSystem.load(std::memory_order_acquire) != nullptr ||
           mSystemPtr.load(std::memory_order_acquire) != nullptr;
}

bool FmodCapture::ensureHookInstalled() {
    if (mImpl->hookInstalled) {
        return true;
    }

    HMODULE hMod = GetModuleHandleW(L"fmod64.dll");
    if (!hMod) {
        return false;
    }

    auto& api = mImpl->api;
    api.module                = hMod;
    api.targetCppUpdate       = reinterpret_cast<void*>(GetProcAddress(hMod, "?update@System@FMOD@@QEAA?AW4FMOD_RESULT@@XZ"));
    api.getVersion            = reinterpret_cast<PFN_System_GetVersion>(GetProcAddress(hMod, "FMOD_System_GetVersion"));
    api.getOutput             = reinterpret_cast<PFN_System_GetOutput>(GetProcAddress(hMod, "FMOD_System_GetOutput"));
    api.setOutput             = reinterpret_cast<PFN_System_SetOutput>(GetProcAddress(hMod, "FMOD_System_SetOutput"));
    api.getSoftwareFormat     = reinterpret_cast<PFN_System_GetSoftwareFormat>(GetProcAddress(hMod, "FMOD_System_GetSoftwareFormat"));
    api.getDSPBufferSize      = reinterpret_cast<PFN_System_GetDSPBufferSize>(GetProcAddress(hMod, "FMOD_System_GetDSPBufferSize"));
    api.getMasterChannelGroup = reinterpret_cast<PFN_System_GetMasterChannelGroup>(GetProcAddress(hMod, "FMOD_System_GetMasterChannelGroup"));
    api.createDSP             = reinterpret_cast<PFN_System_CreateDSP>(GetProcAddress(hMod, "FMOD_System_CreateDSP"));
    api.lockDSP               = reinterpret_cast<PFN_System_LockDSP>(GetProcAddress(hMod, "FMOD_System_LockDSP"));
    api.unlockDSP             = reinterpret_cast<PFN_System_UnlockDSP>(GetProcAddress(hMod, "FMOD_System_UnlockDSP"));
    api.channelGroupAddDSP    = reinterpret_cast<PFN_ChannelGroup_AddDSP>(GetProcAddress(hMod, "FMOD_ChannelGroup_AddDSP"));
    api.channelGroupRemoveDSP = reinterpret_cast<PFN_ChannelGroup_RemoveDSP>(GetProcAddress(hMod, "FMOD_ChannelGroup_RemoveDSP"));
    api.dspRelease            = reinterpret_cast<PFN_DSP_Release>(GetProcAddress(hMod, "FMOD_DSP_Release"));

    if (!api.resolved()) {
        EnterCriticalSection(&mImpl->statsCs);
        mImpl->lastError = "fmod64.dll loaded, but one or more FMOD 1.09 exported symbols were missing";
        LeaveCriticalSection(&mImpl->statsCs);
        return false;
    }

    MH_STATUS st = MH_CreateHook(
        api.targetCppUpdate,
        reinterpret_cast<void*>(&hookedSystemUpdateEntry),
        reinterpret_cast<void**>(&api.origCppUpdate)
    );
    if (st != MH_OK && st != MH_ERROR_ALREADY_CREATED) {
        EnterCriticalSection(&mImpl->statsCs);
        mImpl->lastError = "MH_CreateHook(FMOD::System::update) failed: " + std::to_string(static_cast<int>(st));
        LeaveCriticalSection(&mImpl->statsCs);
        return false;
    }

    st = MH_EnableHook(api.targetCppUpdate);
    if (st != MH_OK && st != MH_ERROR_ENABLED) {
        EnterCriticalSection(&mImpl->statsCs);
        mImpl->lastError = "MH_EnableHook(FMOD::System::update) failed: " + std::to_string(static_cast<int>(st));
        LeaveCriticalSection(&mImpl->statsCs);
        return false;
    }

    mImpl->hookInstalled = true;
    return true;
}

bool FmodCapture::installHooks() {
    EnterCriticalSection(&mImpl->ctrlCs);
    const bool ok = ensureHookInstalled();
    LeaveCriticalSection(&mImpl->ctrlCs);
    return ok;
}

void FmodCapture::removeHooks() {
    if (isRecording()) {
        stopCapture();
    }
    EnterCriticalSection(&mImpl->ctrlCs);
    if (mImpl->hookInstalled && mImpl->api.targetCppUpdate) {
        MH_DisableHook(mImpl->api.targetCppUpdate);
        MH_RemoveHook(mImpl->api.targetCppUpdate);
        mImpl->hookInstalled = false;
    }
    LeaveCriticalSection(&mImpl->ctrlCs);
}

FmodProbeInfo FmodCapture::probe() {
    FmodProbeInfo info{};
    EnterCriticalSection(&mImpl->ctrlCs);
    info.fmodLoaded    = (GetModuleHandleW(L"fmod64.dll") != nullptr);
    info.hookInstalled = ensureHookInstalled();

    FMOD_SYSTEM* sys = gCapturedSystem.load(std::memory_order_acquire);
    mSystemPtr.store(sys, std::memory_order_release);
    info.systemCaptured  = (sys != nullptr);
    info.systemPtr       = reinterpret_cast<uint64_t>(sys);
    info.updateCalls     = mImpl->updateCalls.load(std::memory_order_relaxed);
    info.updateThreadId  = mImpl->updateThreadId.load(std::memory_order_relaxed);
    info.recording       = mRecording.load(std::memory_order_acquire);
    info.nrtActive       = mImpl->nrtActive.load(std::memory_order_acquire);
    info.nrtMixCalls     = mImpl->nrtMixCalls.load(std::memory_order_relaxed);
    info.nrtSkippedCalls = mImpl->nrtSkippedCalls.load(std::memory_order_relaxed);

    if (sys && mImpl->api.resolved()) {
        unsigned int ver = 0;
        if (mImpl->api.getVersion(sys, &ver) == kFmodOk) {
            info.version = ver;
            char hexBuf[32];
            std::snprintf(hexBuf, sizeof(hexBuf), "0x%08X", ver);
            info.versionHex = hexBuf;
        }
        int outType = -1;
        if (mImpl->api.getOutput(sys, &outType) == kFmodOk) {
            info.outputType     = outType;
            info.outputTypeName = outputTypeName(outType);
        }
        int sr = 0, spk = -1, rawSpk = 0;
        if (mImpl->api.getSoftwareFormat(sys, &sr, &spk, &rawSpk) == kFmodOk) {
            info.sampleRate     = sr;
            info.speakerMode    = spk;
            info.numRawSpeakers = rawSpk;
        }
        unsigned int blen = 0;
        int nbufs = 0;
        if (mImpl->api.getDSPBufferSize(sys, &blen, &nbufs) == kFmodOk) {
            info.dspBufferLen  = blen;
            info.dspNumBuffers = nbufs;
        }
    }

    EnterCriticalSection(&mImpl->statsCs);
    info.lastError = mImpl->lastError;
    LeaveCriticalSection(&mImpl->statsCs);
    LeaveCriticalSection(&mImpl->ctrlCs);
    return info;
}

bool FmodCapture::startCapture(const FmodCaptureConfig& cfg, std::string& outError) {
    if (cfg.outputPath.empty()) {
        outError = "outputPath is required";
        return false;
    }

    EnterCriticalSection(&mImpl->ctrlCs);
    if (mRecording.load(std::memory_order_acquire)) {
        LeaveCriticalSection(&mImpl->ctrlCs);
        outError = "FMOD audio capture is already running";
        return false;
    }

    if (!ensureHookInstalled()) {
        LeaveCriticalSection(&mImpl->ctrlCs);
        outError = "fmod64.dll is not loaded or FMOD 1.09 symbols could not be hooked";
        return false;
    }

    FMOD_SYSTEM* sys = gCapturedSystem.load(std::memory_order_acquire);
    if (!sys) {
        // Give the game loop up to 400ms to tick FMOD::System::update once
        for (int i = 0; i < 20 && !sys; ++i) {
            Sleep(20);
            sys = gCapturedSystem.load(std::memory_order_acquire);
        }
    }
    mSystemPtr.store(sys, std::memory_order_release);
    if (!sys) {
        LeaveCriticalSection(&mImpl->ctrlCs);
        outError = "FMOD::System* not captured yet (waiting for game audio tick)";
        return false;
    }

    mImpl->pendingCfg   = cfg;
    mImpl->cmdResultOk  = false;
    mImpl->cmdResultErr.clear();
    ResetEvent(mImpl->cmdDoneEvent);
    mImpl->pendingCmd.store(static_cast<int>(FmodCaptureImpl::PendingCmd::Start), std::memory_order_release);

    // Wait up to 1500ms for Minecraft's FMOD thread to execute Start cleanly.
    const DWORD wr = WaitForSingleObject(mImpl->cmdDoneEvent, 1500);
    if (wr != WAIT_OBJECT_0) {
        // Fallback: claim pending command and run directly under updateCs (FMOD API is internally mutex-protected).
        EnterCriticalSection(&mImpl->updateCs);
        const int taken = mImpl->pendingCmd.exchange(0, std::memory_order_acq_rel);
        if (taken == static_cast<int>(FmodCaptureImpl::PendingCmd::Start)) {
            executeStartOnFmodThread(mImpl, sys);
        }
        LeaveCriticalSection(&mImpl->updateCs);
    }

    const bool ok = mImpl->cmdResultOk;
    if (ok) {
        mRecording.store(true, std::memory_order_release);
    } else {
        outError = mImpl->cmdResultErr.empty() ? "Failed to start FMOD DSP capture" : mImpl->cmdResultErr;
    }
    LeaveCriticalSection(&mImpl->ctrlCs);
    return ok;
}

AudioCaptureSummary FmodCapture::stopCapture() {
    AudioCaptureSummary sum{};
    EnterCriticalSection(&mImpl->ctrlCs);
    if (!mRecording.load(std::memory_order_acquire)) {
        sum.ok    = false;
        sum.error = "FMOD audio capture is not running";
        LeaveCriticalSection(&mImpl->ctrlCs);
        return sum;
    }

    FMOD_SYSTEM* sys = mImpl->activeSystem ? mImpl->activeSystem : gCapturedSystem.load(std::memory_order_acquire);
    ResetEvent(mImpl->cmdDoneEvent);
    mImpl->pendingCmd.store(static_cast<int>(FmodCaptureImpl::PendingCmd::Stop), std::memory_order_release);

    const DWORD wr = WaitForSingleObject(mImpl->cmdDoneEvent, 1500);
    if (wr != WAIT_OBJECT_0) {
        EnterCriticalSection(&mImpl->updateCs);
        const int taken = mImpl->pendingCmd.exchange(0, std::memory_order_acq_rel);
        if (taken == static_cast<int>(FmodCaptureImpl::PendingCmd::Stop)) {
            executeStopOnFmodThread(mImpl, sys);
        }
        LeaveCriticalSection(&mImpl->updateCs);
    }

    mRecording.store(false, std::memory_order_release);

    const uint64_t frames = mImpl->framesWritten.load(std::memory_order_acquire);
    const uint64_t bytes  = mImpl->bytesWritten.load(std::memory_order_acquire);

    EnterCriticalSection(&mImpl->statsCs);
    sum.ok            = mImpl->lastError.empty();
    sum.captureMode   = mImpl->captureMode;
    sum.outputPath    = mImpl->outputPath;
    sum.sampleRate    = mImpl->sampleRate;
    sum.channels      = mImpl->channels;
    sum.bitsPerSample = 16;
    sum.framesWritten = frames;
    sum.bytesWritten  = bytes;
    sum.durationSec   = (mImpl->sampleRate > 0) ? (static_cast<double>(frames) / static_cast<double>(mImpl->sampleRate)) : 0.0;
    sum.peakDb        = linearToDb(mImpl->peakLinear);
    const double rms  = (mImpl->sampleCount > 0) ? std::sqrt(mImpl->sumSq / static_cast<double>(mImpl->sampleCount)) : 0.0;
    sum.rmsDb         = linearToDb(rms);
    sum.error         = mImpl->lastError;

    mImpl->lastSnapshot.recording     = false;
    mImpl->lastSnapshot.captureMode   = sum.captureMode;
    mImpl->lastSnapshot.outputPath    = sum.outputPath;
    mImpl->lastSnapshot.sampleRate    = sum.sampleRate;
    mImpl->lastSnapshot.channels      = sum.channels;
    mImpl->lastSnapshot.bitsPerSample = 16;
    mImpl->lastSnapshot.framesWritten = sum.framesWritten;
    mImpl->lastSnapshot.bytesWritten  = sum.bytesWritten;
    mImpl->lastSnapshot.durationSec   = sum.durationSec;
    mImpl->lastSnapshot.peakDb        = sum.peakDb;
    mImpl->lastSnapshot.rmsDb         = sum.rmsDb;
    mImpl->lastSnapshot.lastError     = sum.error;
    LeaveCriticalSection(&mImpl->statsCs);

    LeaveCriticalSection(&mImpl->ctrlCs);
    return sum;
}

AudioCaptureStatus FmodCapture::status() const {
    AudioCaptureStatus st{};
    EnterCriticalSection(&mImpl->statsCs);
    if (mRecording.load(std::memory_order_acquire)) {
        const uint64_t frames = mImpl->framesWritten.load(std::memory_order_acquire);
        const uint64_t bytes  = mImpl->bytesWritten.load(std::memory_order_acquire);
        st.recording     = true;
        st.captureMode   = mImpl->captureMode;
        st.outputPath    = mImpl->outputPath;
        st.sampleRate    = mImpl->sampleRate;
        st.channels      = mImpl->channels;
        st.bitsPerSample = 16;
        st.framesWritten = frames;
        st.bytesWritten  = bytes;
        st.durationSec   = (mImpl->sampleRate > 0) ? (static_cast<double>(frames) / static_cast<double>(mImpl->sampleRate)) : 0.0;
        st.peakDb        = linearToDb(mImpl->peakLinear);
        const double rms = (mImpl->sampleCount > 0) ? std::sqrt(mImpl->sumSq / static_cast<double>(mImpl->sampleCount)) : 0.0;
        st.rmsDb         = linearToDb(rms);
        st.lastError     = mImpl->lastError;
    } else {
        st = mImpl->lastSnapshot;
        st.recording = false;
    }
    LeaveCriticalSection(&mImpl->statsCs);
    return st;
}

void FmodCapture::onVideoFrameStepped(double stepFps) noexcept {
    if (!mImpl || !mImpl->nrtActive.load(std::memory_order_acquire)) {
        return;
    }
    if (stepFps <= 0.1) stepFps = 60.0;
    const double samplesPerFrame = static_cast<double>(mImpl->sampleRate) / stepFps;
    const int64_t addMilli = static_cast<int64_t>(std::llround(samplesPerFrame * 1000.0));
    if (addMilli > 0) {
        mImpl->nrtSampleDebtMilli.fetch_add(addMilli, std::memory_order_acq_rel);
    }
}

} // namespace nemc_cinema::hook
