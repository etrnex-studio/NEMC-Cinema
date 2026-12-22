#include "audio_capture.hpp"

#include <audioclient.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <propidl.h>

#if defined(__has_include) && __has_include(<audioclientactivationparams.h>)
#include <audioclientactivationparams.h>
#define NEMC_HAS_PROCESS_LOOPBACK_HEADER 1
#else
#define NEMC_HAS_PROCESS_LOOPBACK_HEADER 0
#endif

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

namespace nemc_cinema::hook {

struct AudioCapture::Session {
    mutable CRITICAL_SECTION lock{};
    HANDLE                   stopEvent   = nullptr;
    HANDLE                   readyEvent  = nullptr;
    std::atomic<bool>        recording{false};
    std::atomic<bool>        initOk{false};

    AudioCaptureConfig config{};
    std::string        captureMode   = "starting";
    std::string        lastError;
    uint64_t           framesWritten = 0;
    uint64_t           bytesWritten  = 0;
    double             peakLinear    = 0.0;
    double             sumSq         = 0.0;
    uint64_t           sampleCount   = 0;

    Session() {
        InitializeCriticalSection(&lock);
    }

    ~Session() {
        if (stopEvent) {
            CloseHandle(stopEvent);
            stopEvent = nullptr;
        }
        if (readyEvent) {
            CloseHandle(readyEvent);
            readyEvent = nullptr;
        }
        DeleteCriticalSection(&lock);
    }

    Session(const Session&) = delete;
    Session& operator=(const Session&) = delete;
};

namespace {

#if !NEMC_HAS_PROCESS_LOOPBACK_HEADER
#ifndef VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
#define VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK L"VAD\\Process_Loopback"
#endif

enum PROCESS_LOOPBACK_MODE {
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1
};

struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
    DWORD                 TargetProcessId;
    PROCESS_LOOPBACK_MODE ProcessLoopbackMode;
};

enum AUDIOCLIENT_ACTIVATION_TYPE {
    AUDIOCLIENT_ACTIVATION_TYPE_DEFAULT          = 0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1
};

struct AUDIOCLIENT_ACTIVATION_PARAMS {
    AUDIOCLIENT_ACTIVATION_TYPE ActivationType;
    union {
        AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    };
};
#endif

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000u
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000u
#endif
#ifndef AUDCLNT_E_DEVICE_INVALIDATED
#define AUDCLNT_E_DEVICE_INVALIDATED static_cast<HRESULT>(0x88890004L)
#endif

using PFN_ActivateAudioInterfaceAsync = HRESULT(WINAPI*)(
    LPCWSTR                                   deviceInterfacePath,
    REFIID                                    riid,
    PROPVARIANT*                              activationParams,
    IActivateAudioInterfaceCompletionHandler* completionHandler,
    IActivateAudioInterfaceAsyncOperation**   activationOperation
);

using PFN_CoInitializeEx   = HRESULT(WINAPI*)(LPVOID, DWORD);
using PFN_CoUninitialize   = void(WINAPI*)();
using PFN_CoCreateInstance = HRESULT(WINAPI*)(REFCLSID, LPUNKNOWN, DWORD, REFIID, LPVOID*);

static const CLSID kClsidMMDeviceEnumerator = {
    0xBCDE0395, 0xE52F, 0x467C, {0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}
};
static const IID kIidIMMDeviceEnumerator = {
    0xA95664D2, 0x9614, 0x4F35, {0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}
};
static const IID kIidIAudioClient = {
    0x1CB9AD4C, 0xDBFA, 0x4C32, {0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}
};
static const IID kIidIAudioCaptureClient = {
    0xC8ADBD64, 0xE71E, 0x48A0, {0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}
};
static const IID kIidIActivateCompletionHandler = {
    0x41D949AB, 0x9862, 0x444A, {0x80, 0xF6, 0xC2, 0x61, 0x33, 0x4D, 0xA5, 0xEB}
};
static const IID kIidIAgileObject = {
    0x94EA2B94, 0xE9CC, 0x49E0, {0xC0, 0xFF, 0xEE, 0x64, 0xCA, 0x8F, 0x5B, 0x90}
};

struct ScopedCs {
    CRITICAL_SECTION* cs;
    explicit ScopedCs(CRITICAL_SECTION* c) : cs(c) { EnterCriticalSection(cs); }
    ~ScopedCs() { LeaveCriticalSection(cs); }
};

std::string formatHexHr(HRESULT hr) {
    char buf[32]{};
    std::snprintf(buf, sizeof(buf), "0x%08lX", static_cast<unsigned long>(hr));
    return std::string(buf);
}

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int len = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (len <= 0) return {};
    std::wstring out(static_cast<size_t>(len), L'\0');
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), static_cast<int>(s.size()), out.data(), len) <= 0) {
        return {};
    }
    return out;
}

void ensureParentDirectories(const std::wstring& filePath) {
    size_t lastSep = filePath.find_last_of(L"\\/");
    if (lastSep == std::wstring::npos || lastSep == 0) return;
    std::wstring dir = filePath.substr(0, lastSep);
    if (dir.empty()) return;

    size_t start = 0;
    if (dir.size() >= 2 && dir[1] == L':') {
        start = 3; // skip "C:\"
    } else if (dir.size() >= 2 && dir[0] == L'\\' && dir[1] == L'\\') {
        // UNC path \\server\share\...
        size_t s1 = dir.find(L'\\', 2);
        size_t s2 = (s1 != std::wstring::npos) ? dir.find(L'\\', s1 + 1) : std::wstring::npos;
        start = (s2 != std::wstring::npos) ? (s2 + 1) : dir.size();
    }

    for (size_t i = start; i <= dir.size(); ++i) {
        if (i == dir.size() || dir[i] == L'\\' || dir[i] == L'/') {
            if (i > start) {
                std::wstring sub = dir.substr(0, i);
                CreateDirectoryW(sub.c_str(), nullptr);
            }
        }
    }
}

double linearToDb(double v) {
    if (v <= 1e-5) return -96.0;
    return std::max(-96.0, 20.0 * std::log10(v));
}

bool writeAll(HANDLE file, const void* data, DWORD totalBytes, DWORD& outWritten, DWORD& outErr) {
    outWritten = 0;
    outErr     = 0;
    const auto* ptr = static_cast<const uint8_t*>(data);
    while (outWritten < totalBytes) {
        DWORD chunk = 0;
        if (!WriteFile(file, ptr + outWritten, totalBytes - outWritten, &chunk, nullptr)) {
            outErr = GetLastError();
            return false;
        }
        if (chunk == 0) {
            outErr = ERROR_WRITE_FAULT;
            return false;
        }
        outWritten += chunk;
    }
    return true;
}

bool writeWavHeader(HANDLE file, uint32_t sampleRate, uint16_t channels, uint16_t bitsPerSample, uint32_t dataBytes, DWORD& outErr) {
    outErr = 0;
    uint8_t hdr[44]{};
    const uint32_t riffSize   = 36u + dataBytes;
    const uint16_t blockAlign = static_cast<uint16_t>(channels * (bitsPerSample / 8u));
    const uint32_t byteRate   = sampleRate * blockAlign;
    const uint16_t audioFmt   = 1u; // PCM
    const uint32_t fmtChunkSz = 16u;

    std::memcpy(hdr + 0, "RIFF", 4);
    std::memcpy(hdr + 4, &riffSize, 4);
    std::memcpy(hdr + 8, "WAVE", 4);
    std::memcpy(hdr + 12, "fmt ", 4);
    std::memcpy(hdr + 16, &fmtChunkSz, 4);
    std::memcpy(hdr + 20, &audioFmt, 2);
    std::memcpy(hdr + 22, &channels, 2);
    std::memcpy(hdr + 24, &sampleRate, 4);
    std::memcpy(hdr + 28, &byteRate, 4);
    std::memcpy(hdr + 32, &blockAlign, 2);
    std::memcpy(hdr + 34, &bitsPerSample, 2);
    std::memcpy(hdr + 36, "data", 4);
    std::memcpy(hdr + 40, &dataBytes, 4);

    LARGE_INTEGER zero{};
    if (!SetFilePointerEx(file, zero, nullptr, FILE_BEGIN)) {
        outErr = GetLastError();
        return false;
    }
    DWORD written = 0;
    return writeAll(file, hdr, sizeof(hdr), written, outErr);
}

/**
 * Self-contained async activation handler owning its own AUDIOCLIENT_ACTIVATION_PARAMS
 * and PROPVARIANT on the heap so a caller timeout can never invalidate memory while
 * Windows MMDevApi still holds a COM reference.
 */
class ActivationHandler final : public IActivateAudioInterfaceCompletionHandler {
public:
    explicit ActivationHandler(DWORD targetPid) : mRefCount(1) {
        mDoneEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        mActParams.ActivationType                            = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
        mActParams.ProcessLoopbackParams.TargetProcessId     = targetPid;
        mActParams.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
        mProp.vt                                             = VT_BLOB;
        mProp.blob.cbSize                                    = sizeof(mActParams);
        mProp.blob.pBlobData                                 = reinterpret_cast<BYTE*>(&mActParams);
    }

    ~ActivationHandler() {
        if (mAudioClient) {
            mAudioClient->Release();
            mAudioClient = nullptr;
        }
        if (mDoneEvent) {
            CloseHandle(mDoneEvent);
            mDoneEvent = nullptr;
        }
    }

    PROPVARIANT* propVariant() { return &mProp; }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppvObject) override {
        if (!ppvObject) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kIidIActivateCompletionHandler) || IsEqualIID(riid, kIidIAgileObject)) {
            *ppvObject = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppvObject = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return static_cast<ULONG>(InterlockedIncrement(&mRefCount));
    }

    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = static_cast<ULONG>(InterlockedDecrement(&mRefCount));
        if (r == 0) delete this;
        return r;
    }

    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* op) override {
        if (mCompleted.exchange(true, std::memory_order_acq_rel)) {
            return S_OK;
        }
        if (op) {
            HRESULT hrAct = E_FAIL;
            IUnknown* unk = nullptr;
            HRESULT hrRes = op->GetActivateResult(&hrAct, &unk);
            if (SUCCEEDED(hrRes) && SUCCEEDED(hrAct) && unk) {
                IAudioClient* client = nullptr;
                HRESULT hrQi = unk->QueryInterface(kIidIAudioClient, reinterpret_cast<void**>(&client));
                if (SUCCEEDED(hrQi) && client) {
                    mAudioClient = client;
                    mResultHr    = S_OK;
                } else {
                    mResultHr = hrQi;
                }
                unk->Release();
            } else {
                mResultHr = FAILED(hrRes) ? hrRes : hrAct;
            }
        }
        if (mDoneEvent) SetEvent(mDoneEvent);
        return S_OK;
    }

    bool wait(DWORD timeoutMs, IAudioClient*& outClient, HRESULT& outHr, bool& outTimedOut) {
        outClient   = nullptr;
        outHr       = E_FAIL;
        outTimedOut = false;
        if (!mDoneEvent) return false;
        if (WaitForSingleObject(mDoneEvent, timeoutMs) != WAIT_OBJECT_0) {
            outHr       = HRESULT_FROM_WIN32(ERROR_TIMEOUT);
            outTimedOut = true;
            return false;
        }
        outHr = mResultHr;
        if (SUCCEEDED(mResultHr) && mAudioClient) {
            mAudioClient->AddRef();
            outClient = mAudioClient;
            return true;
        }
        return false;
    }

private:
    volatile LONG                 mRefCount    = 1;
    std::atomic<bool>             mCompleted{false};
    HANDLE                        mDoneEvent   = nullptr;
    AUDIOCLIENT_ACTIVATION_PARAMS mActParams{};
    PROPVARIANT                   mProp{};
    IAudioClient*                 mAudioClient = nullptr;
    HRESULT                       mResultHr    = E_FAIL;
};

} // namespace

AudioCaptureStatus AudioCapture::snapshotFromSession(const std::shared_ptr<AudioCapture::Session>& s) {
    ScopedCs lock(&s->lock);
    AudioCaptureStatus st{};
    st.recording     = s->recording.load(std::memory_order_acquire);
    st.captureMode   = s->captureMode;
    st.outputPath    = s->config.outputPath;
    st.sampleRate    = s->config.sampleRate;
    st.channels      = s->config.channels;
    st.bitsPerSample = s->config.bitsPerSample;
    st.framesWritten = s->framesWritten;
    st.bytesWritten  = s->bytesWritten;
    st.durationSec   = s->config.sampleRate > 0 ? static_cast<double>(s->framesWritten) / static_cast<double>(s->config.sampleRate) : 0.0;
    st.peakDb        = linearToDb(s->peakLinear);
    st.rmsDb         = s->sampleCount > 0 ? linearToDb(std::sqrt(s->sumSq / static_cast<double>(s->sampleCount))) : -96.0;
    st.lastError     = s->lastError;
    return st;
}

// Intentionally immortal singleton so ~AudioCapture() never executes under DLL_PROCESS_DETACH loader lock.
// Explicit cleanup is driven by NemcCinemaHookShutdown() -> AudioCapture::instance().stopCapture().
AudioCapture& AudioCapture::instance() {
    static AudioCapture* sInst = new AudioCapture();
    return *sInst;
}

AudioCapture::AudioCapture() {
    InitializeCriticalSection(&mLock);
}

bool AudioCapture::startCapture(const AudioCaptureConfig& cfg, std::string& outError) {
    if (cfg.outputPath.empty()) {
        outError = "outputPath is required for audio capture";
        return false;
    }
    if (utf8ToWide(cfg.outputPath).empty()) {
        outError = "outputPath is not valid UTF-8";
        return false;
    }

    std::shared_ptr<Session> session;
    {
        ScopedCs lock(&mLock);
        if (mThread != nullptr) {
            if (WaitForSingleObject(mThread, 0) == WAIT_OBJECT_0) {
                CloseHandle(mThread);
                mThread = nullptr;
                mActiveSession.reset();
            } else {
                outError = "Audio capture is already running (or previous capture is still stopping)";
                return false;
            }
        }

        session = std::make_shared<Session>();
        session->config               = cfg;
        session->config.sampleRate    = std::clamp(cfg.sampleRate > 0 ? cfg.sampleRate : 48000, 16000, 96000);
        session->config.channels      = std::clamp(cfg.channels > 0 ? cfg.channels : 2, 1, 2);
        session->config.bitsPerSample = 16;
        session->captureMode          = "starting";

        session->stopEvent  = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        session->readyEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!session->stopEvent || !session->readyEvent) {
            outError = "CreateEventW failed for audio capture";
            return false;
        }

        session->recording.store(true, std::memory_order_release);
        auto* arg = new std::shared_ptr<Session>(session);
        mThread = CreateThread(nullptr, 0, &AudioCapture::captureThreadProc, arg, 0, nullptr);
        if (!mThread) {
            delete arg;
            session->recording.store(false, std::memory_order_release);
            outError = "CreateThread failed for audio capture";
            return false;
        }
        mActiveSession = session;
    }

    // Safe to wait on session->readyEvent outside mLock because our local shared_ptr owns the handle.
    DWORD wr = WaitForSingleObject(session->readyEvent, 4000);
    if (wr != WAIT_OBJECT_0 || !session->initOk.load(std::memory_order_acquire)) {
        std::string err;
        {
            ScopedCs lock(&session->lock);
            err = session->lastError.empty() ? "Timed out initializing WASAPI loopback audio capture" : session->lastError;
        }
        stopCapture();
        outError = err;
        return false;
    }

    return true;
}

AudioCaptureSummary AudioCapture::stopCapture() {
    HANDLE th = nullptr;
    std::shared_ptr<Session> session;
    {
        ScopedCs lock(&mLock);
        th      = mThread;
        session = mActiveSession;
    }

    if (!th || !session) {
        AudioCaptureSummary idle{};
        idle.ok    = false;
        idle.error = "Audio capture is not running";
        return idle;
    }

    if (session->stopEvent) {
        SetEvent(session->stopEvent);
    }

    DWORD wr = WaitForSingleObject(th, 5000);
    if (wr != WAIT_OBJECT_0) {
        // Thread is still running: DO NOT close mThread or clear mActiveSession (prevents aliasing & handle UAF).
        AudioCaptureStatus snap = snapshotFromSession(session);
        AudioCaptureSummary sum{};
        sum.ok            = false;
        sum.captureMode   = snap.captureMode;
        sum.outputPath    = snap.outputPath;
        sum.sampleRate    = snap.sampleRate;
        sum.channels      = snap.channels;
        sum.bitsPerSample = snap.bitsPerSample;
        sum.framesWritten = snap.framesWritten;
        sum.bytesWritten  = snap.bytesWritten;
        sum.durationSec   = snap.durationSec;
        sum.peakDb        = snap.peakDb;
        sum.rmsDb         = snap.rmsDb;
        sum.error         = "Timed out waiting for WASAPI audio capture thread to stop";
        return sum;
    }

    AudioCaptureStatus snap = snapshotFromSession(session);
    {
        ScopedCs lock(&mLock);
        if (mThread == th) {
            CloseHandle(mThread);
            mThread = nullptr;
        }
        if (mActiveSession == session) {
            mActiveSession.reset();
        }
        mLastSnapshot            = snap;
        mLastSnapshot.recording  = false;
        mLastSnapshot.captureMode = "idle";
    }

    AudioCaptureSummary sum{};
    sum.ok            = snap.lastError.empty() && !snap.outputPath.empty();
    sum.captureMode   = snap.captureMode;
    sum.outputPath    = snap.outputPath;
    sum.sampleRate    = snap.sampleRate;
    sum.channels      = snap.channels;
    sum.bitsPerSample = snap.bitsPerSample;
    sum.framesWritten = snap.framesWritten;
    sum.bytesWritten  = snap.bytesWritten;
    sum.durationSec   = snap.durationSec;
    sum.peakDb        = snap.peakDb;
    sum.rmsDb         = snap.rmsDb;
    sum.error         = snap.lastError;
    return sum;
}

AudioCaptureStatus AudioCapture::status() const {
    std::shared_ptr<Session> session;
    AudioCaptureStatus fallback{};
    {
        ScopedCs lock(&mLock);
        session  = mActiveSession;
        fallback = mLastSnapshot;
    }
    if (session) {
        return snapshotFromSession(session);
    }
    return fallback;
}

DWORD WINAPI AudioCapture::captureThreadProc(LPVOID param) {
    std::unique_ptr<std::shared_ptr<Session>> owned(static_cast<std::shared_ptr<Session>*>(param));
    if (owned && *owned) {
        captureLoop(*owned);
    }
    return 0;
}

void AudioCapture::captureLoop(const std::shared_ptr<Session>& session) {
    auto isStopping = [&]() -> bool {
        return session->stopEvent && WaitForSingleObject(session->stopEvent, 0) == WAIT_OBJECT_0;
    };

    auto failInit = [&](const std::string& msg) {
        {
            ScopedCs lock(&session->lock);
            session->lastError   = msg;
            session->captureMode = "idle";
        }
        session->initOk.store(false, std::memory_order_release);
        session->recording.store(false, std::memory_order_release);
        if (session->readyEvent) SetEvent(session->readyEvent);
    };

    HMODULE hOle = LoadLibraryW(L"ole32.dll");
    HMODULE hMm  = LoadLibraryW(L"mmdevapi.dll");
    if (!hOle) {
        if (hMm) FreeLibrary(hMm);
        failInit("Failed to load ole32.dll");
        return;
    }

    auto pCoInit   = reinterpret_cast<PFN_CoInitializeEx>(GetProcAddress(hOle, "CoInitializeEx"));
    auto pCoUninit = reinterpret_cast<PFN_CoUninitialize>(GetProcAddress(hOle, "CoUninitialize"));
    auto pCoCreate = reinterpret_cast<PFN_CoCreateInstance>(GetProcAddress(hOle, "CoCreateInstance"));
    auto pActivate = hMm ? reinterpret_cast<PFN_ActivateAudioInterfaceAsync>(GetProcAddress(hMm, "ActivateAudioInterfaceAsync")) : nullptr;

    if (!pCoInit || !pCoUninit || !pCoCreate) {
        if (hMm) FreeLibrary(hMm);
        FreeLibrary(hOle);
        failInit("Missing COM entrypoints in ole32.dll");
        return;
    }

    const HRESULT hrCo = pCoInit(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hrCo) && hrCo != RPC_E_CHANGED_MODE) {
        if (hMm) FreeLibrary(hMm);
        FreeLibrary(hOle);
        failInit("CoInitializeEx failed (hr=" + formatHexHr(hrCo) + ")");
        return;
    }
    const bool needCoUninit = SUCCEEDED(hrCo);

    bool asyncTimedOut = false;
    auto cleanupLibs = [&]() {
        if (needCoUninit) pCoUninit();
        // Never unload mmdevapi/ole32 if an ActivateAudioInterfaceAsync call is still outstanding!
        if (!asyncTimedOut) {
            if (hMm) FreeLibrary(hMm);
            FreeLibrary(hOle);
        }
    };

    AudioCaptureConfig cfg{};
    {
        ScopedCs lock(&session->lock);
        cfg = session->config;
    }

    WAVEFORMATEX wfx{};
    wfx.wFormatTag      = WAVE_FORMAT_PCM;
    wfx.nChannels       = static_cast<WORD>(cfg.channels);
    wfx.nSamplesPerSec  = static_cast<DWORD>(cfg.sampleRate);
    wfx.wBitsPerSample  = static_cast<WORD>(cfg.bitsPerSample);
    wfx.nBlockAlign     = static_cast<WORD>(wfx.nChannels * (wfx.wBitsPerSample / 8));
    wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;
    wfx.cbSize          = 0;

    const DWORD streamFlags =
        AUDCLNT_STREAMFLAGS_LOOPBACK |
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY |
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
    const REFERENCE_TIME hnsBuffer = 200 * 10000; // 200ms buffer

    IAudioClient*        audioClient   = nullptr;
    IAudioCaptureClient* captureClient = nullptr;
    HANDLE               sampleEvent   = nullptr;
    HANDLE               wavFile       = INVALID_HANDLE_VALUE;
    std::string          modeName;
    std::string          procFailNote;

    // 1. Prefer Win10 20348+ / Win11 Process-Specific Loopback (captures ONLY this Minecraft PID tree).
    if (cfg.processOnly && pActivate && !isStopping()) {
        auto* handler = new ActivationHandler(GetCurrentProcessId());
        IActivateAudioInterfaceAsyncOperation* asyncOp = nullptr;
        HRESULT hrAct = pActivate(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            kIidIAudioClient,
            handler->propVariant(),
            handler,
            &asyncOp
        );
        if (SUCCEEDED(hrAct)) {
            HRESULT hrDone = E_FAIL;
            bool timedOut = false;
            IAudioClient* procClient = nullptr;
            if (handler->wait(2800, procClient, hrDone, timedOut) && procClient) {
                HRESULT hrInit = procClient->Initialize(AUDCLNT_SHAREMODE_SHARED, streamFlags, hnsBuffer, 0, &wfx, nullptr);
                if (SUCCEEDED(hrInit)) {
                    audioClient = procClient;
                    modeName    = "process_loopback";
                } else {
                    procFailNote = "process_loopback Initialize hr=" + formatHexHr(hrInit);
                    procClient->Release();
                }
            } else {
                if (timedOut) asyncTimedOut = true;
                procFailNote = "process_loopback wait hr=" + formatHexHr(hrDone);
            }
        } else {
            procFailNote = "ActivateAudioInterfaceAsync hr=" + formatHexHr(hrAct);
        }
        if (asyncOp) asyncOp->Release();
        handler->Release();
    }

    if (isStopping()) {
        if (audioClient) audioClient->Release();
        cleanupLibs();
        failInit("Audio capture cancelled before start");
        return;
    }

    // 2. Graceful fallback to default render-endpoint loopback on older Windows 10 builds.
    if (!audioClient) {
        IMMDeviceEnumerator* devEnum = nullptr;
        IMMDevice*           device  = nullptr;
        IAudioClient*        sysClient = nullptr;
        HRESULT hrSys = pCoCreate(kClsidMMDeviceEnumerator, nullptr, CLSCTX_ALL, kIidIMMDeviceEnumerator, reinterpret_cast<void**>(&devEnum));
        if (SUCCEEDED(hrSys) && devEnum) {
            hrSys = devEnum->GetDefaultAudioEndpoint(eRender, eConsole, &device);
            if (SUCCEEDED(hrSys) && device) {
                hrSys = device->Activate(kIidIAudioClient, CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&sysClient));
                device->Release();
            }
            devEnum->Release();
        }
        if (sysClient) {
            HRESULT hrInit = sysClient->Initialize(AUDCLNT_SHAREMODE_SHARED, streamFlags, hnsBuffer, 0, &wfx, nullptr);
            if (SUCCEEDED(hrInit)) {
                audioClient = sysClient;
                modeName    = "system_loopback";
            } else {
                sysClient->Release();
                cleanupLibs();
                failInit("IAudioClient::Initialize failed (sys hr=" + formatHexHr(hrInit) + (procFailNote.empty() ? "" : "; " + procFailNote) + ")");
                return;
            }
        } else {
            cleanupLibs();
            failInit("Failed to activate WASAPI loopback audio client (hr=" + formatHexHr(hrSys) + (procFailNote.empty() ? "" : "; " + procFailNote) + ")");
            return;
        }
    }

    sampleEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    HRESULT hrEv = sampleEvent ? audioClient->SetEventHandle(sampleEvent) : E_OUTOFMEMORY;
    if (!sampleEvent || FAILED(hrEv)) {
        if (sampleEvent) CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("IAudioClient::SetEventHandle failed (hr=" + formatHexHr(hrEv) + ")");
        return;
    }

    HRESULT hrSvc = audioClient->GetService(kIidIAudioCaptureClient, reinterpret_cast<void**>(&captureClient));
    if (FAILED(hrSvc) || !captureClient) {
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("IAudioClient::GetService(IAudioCaptureClient) failed (hr=" + formatHexHr(hrSvc) + ")");
        return;
    }

    if (isStopping()) {
        captureClient->Release();
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("Audio capture cancelled before file creation");
        return;
    }

    const std::wstring wOut = utf8ToWide(cfg.outputPath);
    if (wOut.empty()) {
        captureClient->Release();
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("Invalid UTF-8 output WAV path");
        return;
    }
    ensureParentDirectories(wOut);

    wavFile = CreateFileW(wOut.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (wavFile == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        captureClient->Release();
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("Failed to create output WAV file (" + cfg.outputPath + ", win32=" + std::to_string(err) + ")");
        return;
    }

    DWORD hdrErr = 0;
    if (!writeWavHeader(wavFile, wfx.nSamplesPerSec, wfx.nChannels, wfx.wBitsPerSample, 0, hdrErr)) {
        CloseHandle(wavFile);
        captureClient->Release();
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("Failed to write initial WAV header (win32=" + std::to_string(hdrErr) + ")");
        return;
    }

    if (isStopping()) {
        CloseHandle(wavFile);
        captureClient->Release();
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("Audio capture cancelled before Start");
        return;
    }

    HRESULT hrStart = audioClient->Start();
    if (FAILED(hrStart)) {
        CloseHandle(wavFile);
        captureClient->Release();
        CloseHandle(sampleEvent);
        audioClient->Release();
        cleanupLibs();
        failInit("IAudioClient::Start failed (hr=" + formatHexHr(hrStart) + ")");
        return;
    }

    {
        ScopedCs lock(&session->lock);
        session->captureMode = modeName;
    }
    session->initOk.store(true, std::memory_order_release);
    if (session->readyEvent) SetEvent(session->readyEvent);

    // 3. Real-time capture loop (drains all available WASAPI packets & maintains exact PCM timeline).
    constexpr uint64_t kMaxWavDataBytes = 0x7FFFFF00ull; // ~2GB safe signed RIFF limit
    std::vector<uint8_t> silenceBuf;
    uint64_t totalDataBytes = 0;
    uint64_t totalFrames    = 0;
    double   peakLin        = 0.0;
    double   sumSq          = 0.0;
    uint64_t sampleCount    = 0;
    std::string runtimeError;

    HANDLE waitHandles[2] = {session->stopEvent, sampleEvent};
    while (true) {
        DWORD wr = WaitForMultipleObjects(2, waitHandles, FALSE, 50);
        if (wr == WAIT_FAILED) {
            runtimeError = "WaitForMultipleObjects failed during audio capture (win32=" + std::to_string(GetLastError()) + ")";
            break;
        }
        const bool stopping = (wr == WAIT_OBJECT_0);

        UINT32 packetFrames = 0;
        while (true) {
            HRESULT hrNext = captureClient->GetNextPacketSize(&packetFrames);
            if (hrNext == AUDCLNT_E_DEVICE_INVALIDATED) {
                runtimeError = "Audio output device was invalidated during capture";
                break;
            }
            if (FAILED(hrNext) || packetFrames == 0) {
                break;
            }

            BYTE*  dataPtr   = nullptr;
            UINT32 numFrames = 0;
            DWORD  flags     = 0;
            HRESULT hrBuf = captureClient->GetBuffer(&dataPtr, &numFrames, &flags, nullptr, nullptr);
            if (hrBuf == AUDCLNT_E_DEVICE_INVALIDATED) {
                runtimeError = "Audio output device was invalidated during GetBuffer";
                break;
            }
            if (FAILED(hrBuf)) {
                break;
            }

            const uint64_t byteLen64 = static_cast<uint64_t>(numFrames) * static_cast<uint64_t>(wfx.nBlockAlign);
            if (numFrames > 0) {
                if (totalDataBytes + byteLen64 > kMaxWavDataBytes) {
                    runtimeError = "WAV 2GB size limit reached; audio capture truncated";
                    captureClient->ReleaseBuffer(numFrames);
                    break;
                }
                const DWORD byteLen = static_cast<DWORD>(byteLen64);
                DWORD written = 0;
                DWORD writeErr = 0;
                bool writeOk = false;

                if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) || !dataPtr) {
                    if (silenceBuf.size() < byteLen) silenceBuf.assign(byteLen, 0);
                    writeOk = writeAll(wavFile, silenceBuf.data(), byteLen, written, writeErr);
                    if (writeOk) {
                        sampleCount += static_cast<uint64_t>(numFrames) * wfx.nChannels;
                    }
                } else {
                    writeOk = writeAll(wavFile, dataPtr, byteLen, written, writeErr);
                    if (writeOk) {
                        const auto* samples = reinterpret_cast<const int16_t*>(dataPtr);
                        const size_t nSamp  = static_cast<size_t>(numFrames) * wfx.nChannels;
                        for (size_t i = 0; i < nSamp; ++i) {
                            const double norm = std::abs(static_cast<double>(samples[i])) / 32768.0;
                            if (norm > peakLin) peakLin = norm;
                            sumSq += norm * norm;
                        }
                        sampleCount += nSamp;
                    }
                }

                totalDataBytes += written;
                totalFrames = (wfx.nBlockAlign > 0) ? (totalDataBytes / wfx.nBlockAlign) : 0;

                if (!writeOk) {
                    runtimeError = "WAV WriteFile failed (win32=" + std::to_string(writeErr) + ")";
                    captureClient->ReleaseBuffer(numFrames);
                    break;
                }
            }
            captureClient->ReleaseBuffer(numFrames);
        }

        {
            ScopedCs lock(&session->lock);
            session->framesWritten = totalFrames;
            session->bytesWritten  = totalDataBytes;
            session->peakLinear    = peakLin;
            session->sumSq         = sumSq;
            session->sampleCount   = sampleCount;
            if (!runtimeError.empty() && session->lastError.empty()) {
                session->lastError = runtimeError;
            }
        }

        if (stopping || !runtimeError.empty()) break;
    }

    audioClient->Stop();

    // Ensure WAV data length is frame-aligned before rewriting RIFF header
    const uint64_t alignedBytes = (wfx.nBlockAlign > 0) ? (totalDataBytes - (totalDataBytes % wfx.nBlockAlign)) : totalDataBytes;
    DWORD finalHdrErr = 0;
    if (!writeWavHeader(wavFile, wfx.nSamplesPerSec, wfx.nChannels, wfx.wBitsPerSample, static_cast<uint32_t>(alignedBytes), finalHdrErr)) {
        if (runtimeError.empty()) {
            runtimeError = "Failed to finalize WAV header (win32=" + std::to_string(finalHdrErr) + ")";
        }
    } else if (!FlushFileBuffers(wavFile)) {
        DWORD flushErr = GetLastError();
        if (runtimeError.empty()) {
            runtimeError = "FlushFileBuffers failed on WAV output (win32=" + std::to_string(flushErr) + ")";
        }
    }
    CloseHandle(wavFile);

    captureClient->Release();
    CloseHandle(sampleEvent);
    audioClient->Release();

    {
        ScopedCs lock(&session->lock);
        session->framesWritten = (wfx.nBlockAlign > 0) ? (alignedBytes / wfx.nBlockAlign) : 0;
        session->bytesWritten  = alignedBytes;
        if (!runtimeError.empty() && session->lastError.empty()) {
            session->lastError = runtimeError;
        }
        session->recording.store(false, std::memory_order_release);
    }

    cleanupLibs();
}

} // namespace nemc_cinema::hook
