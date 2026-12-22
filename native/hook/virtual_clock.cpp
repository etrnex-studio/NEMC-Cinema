#include "virtual_clock.hpp"
#include "../common/protocol.hpp"

#include <MinHook.h>

#include <algorithm>
#include <cmath>

namespace nemc_cinema::hook {

namespace {

using QpcFn       = BOOL(WINAPI*)(LARGE_INTEGER*);
using FileTimeFn  = void(WINAPI*)(LPFILETIME);
using Tick64Fn    = ULONGLONG(WINAPI*)();
using Tick32Fn    = DWORD(WINAPI*)();

QpcFn      gOrigQpc         = nullptr;
FileTimeFn gOrigSysFt       = nullptr;
FileTimeFn gOrigPreciseFt   = nullptr;
Tick64Fn   gOrigTick64      = nullptr;
Tick32Fn   gOrigTick32      = nullptr;
Tick32Fn   gOrigTick32K32   = nullptr;
Tick32Fn   gOrigTimeGetTime = nullptr;

uint64_t fileTimeToU64(const FILETIME& ft) noexcept {
    return (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | static_cast<uint64_t>(ft.dwLowDateTime);
}

FILETIME u64ToFileTime(uint64_t v) noexcept {
    FILETIME ft{};
    ft.dwLowDateTime  = static_cast<DWORD>(v & 0xFFFFFFFFULL);
    ft.dwHighDateTime = static_cast<DWORD>((v >> 32) & 0xFFFFFFFFULL);
    return ft;
}

void* resolveWin32Proc(const char* name) {
    HMODULE kbase = GetModuleHandleW(L"kernelbase.dll");
    if (kbase) {
        if (void* p = reinterpret_cast<void*>(GetProcAddress(kbase, name))) {
            return p;
        }
    }
    HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
    if (k32) {
        return reinterpret_cast<void*>(GetProcAddress(k32, name));
    }
    return nullptr;
}

double clampWatchdogMs(double ms) noexcept {
    if (!std::isfinite(ms)) return 500.0;
    return std::clamp(ms, 100.0, 15000.0);
}

// Lock-free strict monotonic clamp: returns max(candidate, last) and publishes it.
template <typename T>
T monotonicClamp(std::atomic<T>& last, T candidate) noexcept {
    T prev = last.load(std::memory_order_relaxed);
    while (candidate > prev) {
        if (last.compare_exchange_weak(prev, candidate, std::memory_order_acq_rel, std::memory_order_relaxed)) {
            return candidate;
        }
    }
    return prev;
}

} // namespace

VirtualClock& VirtualClock::instance() {
    static VirtualClock sInstance;
    return sInstance;
}

int64_t VirtualClock::realQpc() const noexcept {
    LARGE_INTEGER li{};
    if (gOrigQpc) {
        gOrigQpc(&li);
    } else {
        ::QueryPerformanceCounter(&li);
    }
    return li.QuadPart;
}

int64_t VirtualClock::qpcFrequency() const noexcept {
    return mQpcFreq;
}

uint64_t VirtualClock::realTick64() const noexcept {
    if (gOrigTick64) {
        return static_cast<uint64_t>(gOrigTick64());
    }
    return static_cast<uint64_t>(::GetTickCount64());
}

uint64_t VirtualClock::readRealFileTime(bool precise) const noexcept {
    FILETIME ft{};
    if (precise && gOrigPreciseFt) {
        gOrigPreciseFt(&ft);
    } else if (gOrigSysFt) {
        gOrigSysFt(&ft);
    } else if (precise) {
        ::GetSystemTimePreciseAsFileTime(&ft);
    } else {
        ::GetSystemTimeAsFileTime(&ft);
    }
    return fileTimeToU64(ft);
}

double VirtualClock::realTimeSec() const noexcept {
    if (mQpcFreq <= 0) return 0.0;
    const int64_t now = realQpc();
    return static_cast<double>(now - mStartRealQpc) / static_cast<double>(mQpcFreq);
}

double VirtualClock::virtualTimeSec() const noexcept {
    if (mQpcFreq <= 0) return 0.0;
    const int64_t vq = computeVirtualQpc();
    return static_cast<double>(vq - mStartVirtQpc) / static_cast<double>(mQpcFreq);
}

// SeqLock primitives

void VirtualClock::seqWriteBegin() noexcept {
    const uint64_t s = mSeq.load(std::memory_order_relaxed);
    mSeq.store(s + 1, std::memory_order_relaxed); // odd => write in progress
    std::atomic_thread_fence(std::memory_order_release);
}

void VirtualClock::seqWriteEnd() noexcept {
    const uint64_t s = mSeq.load(std::memory_order_relaxed);
    mSeq.store(s + 1, std::memory_order_release); // even => stable
}

void VirtualClock::readCore(ClockCore& out) const noexcept {
    for (;;) {
        const uint64_t s1 = mSeq.load(std::memory_order_acquire);
        if (s1 & 1ULL) {
            YieldProcessor();
            continue;
        }
        out = mCore;
        std::atomic_thread_fence(std::memory_order_acquire);
        const uint64_t s2 = mSeq.load(std::memory_order_relaxed);
        if (s1 == s2) return;
        YieldProcessor();
    }
}

// Hook installation

void VirtualClock::ensureWinmmHook() {
    AcquireSRWLockExclusive(&mHookLock);
    if (!mTargetTimeGetTime && mHooksInstalled) {
        HMODULE winmm = GetModuleHandleW(L"winmm.dll");
        if (winmm) {
            void* pTgt = reinterpret_cast<void*>(GetProcAddress(winmm, "timeGetTime"));
            if (pTgt && pTgt != mTargetTick32 && pTgt != mTargetTick64 && pTgt != mTargetQpc) {
                if (MH_CreateHook(pTgt, reinterpret_cast<LPVOID>(&VirtualClock::hookedTimeGetTime),
                                  reinterpret_cast<LPVOID*>(&gOrigTimeGetTime)) == MH_OK &&
                    MH_EnableHook(pTgt) == MH_OK) {
                    mTargetTimeGetTime = pTgt;
                }
            }
        }
    }
    ReleaseSRWLockExclusive(&mHookLock);
}

bool VirtualClock::installHooks() {
    AcquireSRWLockExclusive(&mHookLock);
    AcquireSRWLockExclusive(&mLock);
    if (mHooksInstalled) {
        ReleaseSRWLockExclusive(&mLock);
        ReleaseSRWLockExclusive(&mHookLock);
        return true;
    }

    LARGE_INTEGER freq{};
    ::QueryPerformanceFrequency(&freq);
    mQpcFreq = freq.QuadPart > 0 ? freq.QuadPart : 10000000;

    LARGE_INTEGER qpcNow{};
    ::QueryPerformanceCounter(&qpcNow);
    FILETIME ftNow{};
    ::GetSystemTimePreciseAsFileTime(&ftNow);
    const uint64_t tickNow = static_cast<uint64_t>(::GetTickCount64());
    const uint64_t ft64    = fileTimeToU64(ftNow);

    mStartRealQpc = qpcNow.QuadPart;
    mStartVirtQpc = qpcNow.QuadPart;
    mStartVirtFt  = ft64;

    seqWriteBegin();
    mCore                 = ClockCore{};
    mCore.timeScale       = 1.0;
    mCore.frameStepMode   = false;
    mCore.stepFps         = static_cast<double>(proto::kDefaultFps);
    mCore.watchdogMs      = 500.0;
    mCore.realQpcAnchor   = qpcNow.QuadPart;
    mCore.virtQpcAnchor   = static_cast<double>(qpcNow.QuadPart);
    mCore.realFtAnchor    = ft64;
    mCore.virtFtAnchor    = 0.0; // 0-based offset from mStartVirtFt (avoids 57-bit double truncation)
    mCore.realTickAnchor  = tickNow;
    mCore.virtTickAnchor  = static_cast<double>(tickNow);
    seqWriteEnd();

    mFrameStepModeAtomic.store(false, std::memory_order_release);
    mLastQpc.store(qpcNow.QuadPart, std::memory_order_release);
    mLastFt.store(ft64, std::memory_order_release);
    mLastTick.store(tickNow, std::memory_order_release);
    mLockstepFrame    = 0;
    mWatchdogTriggers = 0;
    mLockstepBaseQpc  = mCore.virtQpcAnchor;
    mLockstepBaseFt   = mCore.virtFtAnchor;
    mLockstepBaseTick = mCore.virtTickAnchor;

    ReleaseSRWLockExclusive(&mLock);

    void* pQpc    = resolveWin32Proc("QueryPerformanceCounter");
    void* pSysFt  = resolveWin32Proc("GetSystemTimeAsFileTime");
    void* pPrecFt = resolveWin32Proc("GetSystemTimePreciseAsFileTime");
    void* pTick64 = resolveWin32Proc("GetTickCount64");
    void* pTick32 = resolveWin32Proc("GetTickCount");
    void* pTick32K32 = nullptr;
    if (HMODULE k32 = GetModuleHandleW(L"kernel32.dll")) {
        pTick32K32 = reinterpret_cast<void*>(GetProcAddress(k32, "GetTickCount"));
    }

    bool anyOk = false;

    if (pQpc) {
        if (MH_CreateHook(pQpc, reinterpret_cast<LPVOID>(&VirtualClock::hookedQueryPerformanceCounter),
                          reinterpret_cast<LPVOID*>(&gOrigQpc)) == MH_OK &&
            MH_EnableHook(pQpc) == MH_OK) {
            mTargetQpc = pQpc;
            anyOk = true;
        }
    }

    if (pSysFt && pSysFt != pQpc) {
        if (MH_CreateHook(pSysFt, reinterpret_cast<LPVOID>(&VirtualClock::hookedGetSystemTimeAsFileTime),
                          reinterpret_cast<LPVOID*>(&gOrigSysFt)) == MH_OK &&
            MH_EnableHook(pSysFt) == MH_OK) {
            mTargetSysFt = pSysFt;
            anyOk = true;
        }
    }

    if (pPrecFt && pPrecFt != pSysFt && pPrecFt != pQpc) {
        if (MH_CreateHook(pPrecFt, reinterpret_cast<LPVOID>(&VirtualClock::hookedGetSystemTimePreciseAsFileTime),
                          reinterpret_cast<LPVOID*>(&gOrigPreciseFt)) == MH_OK &&
            MH_EnableHook(pPrecFt) == MH_OK) {
            mTargetPrecFt = pPrecFt;
            anyOk = true;
        }
    }

    if (pTick64 && pTick64 != pQpc && pTick64 != pSysFt && pTick64 != pPrecFt) {
        if (MH_CreateHook(pTick64, reinterpret_cast<LPVOID>(&VirtualClock::hookedGetTickCount64),
                          reinterpret_cast<LPVOID*>(&gOrigTick64)) == MH_OK &&
            MH_EnableHook(pTick64) == MH_OK) {
            mTargetTick64 = pTick64;
            anyOk = true;
        }
    }

    if (pTick32 && pTick32 != pTick64 && pTick32 != pQpc && pTick32 != pSysFt && pTick32 != pPrecFt) {
        if (MH_CreateHook(pTick32, reinterpret_cast<LPVOID>(&VirtualClock::hookedGetTickCount),
                          reinterpret_cast<LPVOID*>(&gOrigTick32)) == MH_OK &&
            MH_EnableHook(pTick32) == MH_OK) {
            mTargetTick32 = pTick32;
            anyOk = true;
        }
    }

    // On Win10/11, kernel32!GetTickCount is a distinct SharedUserData implementation separate from kernelbase!GetTickCount.
    if (pTick32K32 && pTick32K32 != pTick32 && pTick32K32 != pTick64 && pTick32K32 != pQpc) {
        if (MH_CreateHook(pTick32K32, reinterpret_cast<LPVOID>(&VirtualClock::hookedGetTickCountK32),
                          reinterpret_cast<LPVOID*>(&gOrigTick32K32)) == MH_OK &&
            MH_EnableHook(pTick32K32) == MH_OK) {
            mTargetTick32K32 = pTick32K32;
            anyOk = true;
        }
    }

    // Dynamically hook winmm.dll!timeGetTime ONLY if winmm.dll is already loaded (zero new static imports).
    HMODULE winmm = GetModuleHandleW(L"winmm.dll");
    if (winmm) {
        void* pTgt = reinterpret_cast<void*>(GetProcAddress(winmm, "timeGetTime"));
        if (pTgt && pTgt != pTick32 && pTgt != pTick64 && pTgt != pQpc) {
            if (MH_CreateHook(pTgt, reinterpret_cast<LPVOID>(&VirtualClock::hookedTimeGetTime),
                              reinterpret_cast<LPVOID*>(&gOrigTimeGetTime)) == MH_OK &&
                MH_EnableHook(pTgt) == MH_OK) {
                mTargetTimeGetTime = pTgt;
                anyOk = true;
            }
        }
    }

    AcquireSRWLockExclusive(&mLock);
    mHooksInstalled = anyOk;
    ReleaseSRWLockExclusive(&mLock);
    ReleaseSRWLockExclusive(&mHookLock);
    return anyOk;
}

void VirtualClock::removeHooks() {
    AcquireSRWLockExclusive(&mHookLock);
    auto unhook = [](void*& target) {
        if (target) {
            MH_DisableHook(target);
            MH_RemoveHook(target);
            target = nullptr;
        }
    };
    unhook(mTargetTimeGetTime);
    unhook(mTargetTick32K32);
    unhook(mTargetTick32);
    unhook(mTargetTick64);
    unhook(mTargetPrecFt);
    unhook(mTargetSysFt);
    unhook(mTargetQpc);

    // Clear freed MinHook trampoline pointers so realQpc()/realTick64()/readRealFileTime() fall back safely.
    gOrigTimeGetTime = nullptr;
    gOrigTick32K32   = nullptr;
    gOrigTick32      = nullptr;
    gOrigTick64      = nullptr;
    gOrigPreciseFt   = nullptr;
    gOrigSysFt       = nullptr;
    gOrigQpc         = nullptr;

    AcquireSRWLockExclusive(&mLock);
    mHooksInstalled = false;
    ReleaseSRWLockExclusive(&mLock);
    ReleaseSRWLockExclusive(&mHookLock);
}

// Writers (all under mLock + SeqLock bump)

void VirtualClock::beginCapturePause() noexcept {
    AcquireSRWLockExclusive(&mLock);
    seqWriteBegin();
    if (mCore.pauseDepth == 0) {
        mCore.pauseStartQpc  = realQpc();
        mCore.pauseStartFt   = readRealFileTime(true);
        mCore.pauseStartTick = realTick64();
    }
    ++mCore.pauseDepth;
    seqWriteEnd();
    ReleaseSRWLockExclusive(&mLock);
}

void VirtualClock::endCapturePause() noexcept {
    AcquireSRWLockExclusive(&mLock);
    seqWriteBegin();
    if (mCore.pauseDepth > 0) {
        --mCore.pauseDepth;
        if (mCore.pauseDepth == 0) {
            const int64_t  qNow = realQpc();
            const uint64_t fNow = readRealFileTime(true);
            const uint64_t tNow = realTick64();
            if (qNow > mCore.pauseStartQpc)  mCore.pausedQpcAccum  += (qNow - mCore.pauseStartQpc);
            if (fNow > mCore.pauseStartFt)   mCore.pausedFtAccum   += (fNow - mCore.pauseStartFt);
            if (tNow > mCore.pauseStartTick) mCore.pausedTickAccum += (tNow - mCore.pauseStartTick);
        }
    }
    seqWriteEnd();
    ReleaseSRWLockExclusive(&mLock);
}

double VirtualClock::activeRealDelta(
    const ClockCore& c,
    double realNow,
    double realAnchor,
    double pauseStart,
    double pausedAccum
) noexcept {
    const double effNow = (c.pauseDepth > 0) ? pauseStart : realNow;
    const double raw    = effNow > realAnchor ? (effNow - realAnchor) : 0.0;
    const double active = raw - pausedAccum;
    return active > 0.0 ? active : 0.0;
}

double VirtualClock::lockstepOffset(const ClockCore& c, double activeRealElapsedUnits, double unitsPerSec) noexcept {
    const double e   = activeRealElapsedUnits > 0.0 ? activeRealElapsedUnits : 0.0;
    const double dur = unitsPerSec / c.stepFps;
    const double wd  = unitsPerSec * (c.watchdogMs / 1000.0);
    if (e <= dur) return e;          // flow smoothly within the frame
    if (e < dur + wd) return dur;    // hold at the next frame boundary up to watchdogMs
    return e - wd;                   // watchdog: game is waiting on the clock -> release
}

void VirtualClock::reanchorLocked() noexcept {
    const int64_t  qpcNow  = realQpc();
    const uint64_t ftNow   = readRealFileTime(true);
    const uint64_t tickNow = realTick64();

    seqWriteBegin();
    ClockCore& c = mCore;
    if (!c.frameStepMode) {
        const int64_t  dq = qpcNow > c.realQpcAnchor ? (qpcNow - c.realQpcAnchor) : 0;
        const uint64_t df = ftNow > c.realFtAnchor ? (ftNow - c.realFtAnchor) : 0;
        const uint64_t dt = tickNow > c.realTickAnchor ? (tickNow - c.realTickAnchor) : 0;
        c.virtQpcAnchor  += static_cast<double>(dq) * c.timeScale;
        c.virtFtAnchor   += static_cast<double>(df) * c.timeScale;
        c.virtTickAnchor += static_cast<double>(dt) * c.timeScale;
    } else {
        const double aq = activeRealDelta(c, static_cast<double>(qpcNow), static_cast<double>(c.realQpcAnchor),
                                          static_cast<double>(c.pauseStartQpc), static_cast<double>(c.pausedQpcAccum));
        const double af = activeRealDelta(c, static_cast<double>(ftNow), static_cast<double>(c.realFtAnchor),
                                          static_cast<double>(c.pauseStartFt), static_cast<double>(c.pausedFtAccum));
        const double at = activeRealDelta(c, static_cast<double>(tickNow), static_cast<double>(c.realTickAnchor),
                                          static_cast<double>(c.pauseStartTick), static_cast<double>(c.pausedTickAccum));
        c.virtQpcAnchor  += lockstepOffset(c, aq, static_cast<double>(mQpcFreq));
        c.virtFtAnchor   += lockstepOffset(c, af, 10000000.0);
        c.virtTickAnchor += lockstepOffset(c, at, 1000.0);
    }

    const double lastQ = static_cast<double>(mLastQpc.load(std::memory_order_acquire));
    const uint64_t lastFtAbs = mLastFt.load(std::memory_order_acquire);
    const double lastF = lastFtAbs > mStartVirtFt ? static_cast<double>(lastFtAbs - mStartVirtFt) : 0.0;
    const double lastT = static_cast<double>(mLastTick.load(std::memory_order_acquire));
    if (c.virtQpcAnchor < lastQ)  c.virtQpcAnchor  = lastQ;
    if (c.virtFtAnchor < lastF)   c.virtFtAnchor   = lastF;
    if (c.virtTickAnchor < lastT) c.virtTickAnchor = lastT;

    c.realQpcAnchor   = qpcNow;
    c.realFtAnchor    = ftNow;
    c.realTickAnchor  = tickNow;
    c.pausedQpcAccum  = 0;
    c.pausedFtAccum   = 0;
    c.pausedTickAccum = 0;
    if (c.pauseDepth > 0) {
        c.pauseStartQpc  = qpcNow;
        c.pauseStartFt   = ftNow;
        c.pauseStartTick = tickNow;
    }
    seqWriteEnd();
}

double VirtualClock::setTimeScale(double scale) {
    ensureWinmmHook();
    if (!std::isfinite(scale)) scale = 1.0;
    scale = std::clamp(scale, proto::kMinTimeScale, proto::kMaxTimeScale);

    AcquireSRWLockExclusive(&mLock);
    reanchorLocked();
    seqWriteBegin();
    mCore.timeScale = scale;
    seqWriteEnd();
    ReleaseSRWLockExclusive(&mLock);
    return scale;
}

void VirtualClock::setFrameStepMode(bool enabled, double fps, double watchdogMs) {
    ensureWinmmHook();
    if (!std::isfinite(fps) || fps <= 0.0) fps = static_cast<double>(proto::kDefaultFps);
    fps = std::clamp(fps, 1.0, 240.0);

    AcquireSRWLockExclusive(&mLock);
    reanchorLocked();
    seqWriteBegin();
    mCore.frameStepMode = enabled;
    mCore.stepFps       = fps;
    if (watchdogMs > 0.0) {
        mCore.watchdogMs = clampWatchdogMs(watchdogMs);
    } else if (enabled) {
        mCore.watchdogMs = 500.0;
    }
    seqWriteEnd();
    mFrameStepModeAtomic.store(enabled, std::memory_order_release);
    if (enabled) {
        mLockstepFrame    = 0;
        mWatchdogTriggers = 0;
        mLockstepBaseQpc  = mCore.virtQpcAnchor;
        mLockstepBaseFt   = mCore.virtFtAnchor;
        mLockstepBaseTick = mCore.virtTickAnchor;
    }
    ReleaseSRWLockExclusive(&mLock);
}

double VirtualClock::setWatchdogMs(double watchdogMs) {
    const double clamped = clampWatchdogMs(watchdogMs);
    AcquireSRWLockExclusive(&mLock);
    seqWriteBegin();
    mCore.watchdogMs = clamped;
    seqWriteEnd();
    ReleaseSRWLockExclusive(&mLock);
    return clamped;
}

void VirtualClock::resetWatchdogTriggers() {
    AcquireSRWLockExclusive(&mLock);
    mWatchdogTriggers = 0;
    ReleaseSRWLockExclusive(&mLock);
}

void VirtualClock::advanceStep(int frames) {
    if (frames <= 0) return;
    AcquireSRWLockExclusive(&mLock);
    ClockCore& c = mCore;
    if (!c.frameStepMode) {
        ReleaseSRWLockExclusive(&mLock);
        return;
    }
    mLockstepFrame += static_cast<uint64_t>(frames);
    const double totalDtSec = static_cast<double>(mLockstepFrame) / c.stepFps;

    const int64_t  qpcNow  = realQpc();
    const uint64_t ftNow   = readRealFileTime(true);
    const uint64_t tickNow = realTick64();

    const double aq = activeRealDelta(c, static_cast<double>(qpcNow), static_cast<double>(c.realQpcAnchor),
                                      static_cast<double>(c.pauseStartQpc), static_cast<double>(c.pausedQpcAccum));
    const double af = activeRealDelta(c, static_cast<double>(ftNow), static_cast<double>(c.realFtAnchor),
                                      static_cast<double>(c.pauseStartFt), static_cast<double>(c.pausedFtAccum));
    const double at = activeRealDelta(c, static_cast<double>(tickNow), static_cast<double>(c.realTickAnchor),
                                      static_cast<double>(c.pauseStartTick), static_cast<double>(c.pausedTickAccum));

    double curQ = c.virtQpcAnchor  + lockstepOffset(c, aq, static_cast<double>(mQpcFreq));
    double curF = c.virtFtAnchor   + lockstepOffset(c, af, 10000000.0);
    double curT = c.virtTickAnchor + lockstepOffset(c, at, 1000.0);
    curQ = std::max(curQ, static_cast<double>(mLastQpc.load(std::memory_order_acquire)));
    const uint64_t lastFtAbs = mLastFt.load(std::memory_order_acquire);
    const double   lastFtOff = lastFtAbs > mStartVirtFt ? static_cast<double>(lastFtAbs - mStartVirtFt) : 0.0;
    curF = std::max(curF, lastFtOff);
    curT = std::max(curT, static_cast<double>(mLastTick.load(std::memory_order_acquire)));

    double bQ = mLockstepBaseQpc  + totalDtSec * static_cast<double>(mQpcFreq);
    double bF = mLockstepBaseFt   + totalDtSec * 10000000.0;
    double bT = mLockstepBaseTick + totalDtSec * 1000.0;

    // If the watchdog released time past the frame boundary, re-base t0 forward (never jump backwards).
    bool rebased = false;
    if (curQ > bQ + 1.0) { mLockstepBaseQpc  += curQ - bQ; bQ = curQ; rebased = true; }
    if (curF > bF + 1.0) { mLockstepBaseFt   += curF - bF; bF = curF; }
    if (curT > bT + 1.0) { mLockstepBaseTick += curT - bT; bT = curT; }
    if (rebased) ++mWatchdogTriggers;

    seqWriteBegin();
    c.virtQpcAnchor   = bQ;
    c.virtFtAnchor    = bF;
    c.virtTickAnchor  = bT;
    c.realQpcAnchor   = qpcNow;
    c.realFtAnchor    = ftNow;
    c.realTickAnchor  = tickNow;
    c.pausedQpcAccum  = 0;
    c.pausedFtAccum   = 0;
    c.pausedTickAccum = 0;
    if (c.pauseDepth > 0) {
        c.pauseStartQpc  = qpcNow;
        c.pauseStartFt   = ftNow;
        c.pauseStartTick = tickNow;
    }
    seqWriteEnd();
    ReleaseSRWLockExclusive(&mLock);
}

// Lock-free readers

int64_t VirtualClock::computeVirtualQpc() const noexcept {
    ClockCore c;
    readCore(c);
    const int64_t now = realQpc();
    double v = c.virtQpcAnchor;
    if (!c.frameStepMode) {
        const int64_t dq = now > c.realQpcAnchor ? (now - c.realQpcAnchor) : 0;
        v += static_cast<double>(dq) * c.timeScale;
    } else {
        const double aq = activeRealDelta(c, static_cast<double>(now), static_cast<double>(c.realQpcAnchor),
                                          static_cast<double>(c.pauseStartQpc), static_cast<double>(c.pausedQpcAccum));
        v += lockstepOffset(c, aq, static_cast<double>(mQpcFreq));
    }
    return monotonicClamp<int64_t>(mLastQpc, static_cast<int64_t>(v));
}

uint64_t VirtualClock::computeVirtualFileTime(bool precise) const noexcept {
    ClockCore c;
    readCore(c);
    const uint64_t now = readRealFileTime(precise);
    double v = c.virtFtAnchor;
    if (!c.frameStepMode) {
        const uint64_t df = now > c.realFtAnchor ? (now - c.realFtAnchor) : 0;
        v += static_cast<double>(df) * c.timeScale;
    } else {
        const double af = activeRealDelta(c, static_cast<double>(now), static_cast<double>(c.realFtAnchor),
                                          static_cast<double>(c.pauseStartFt), static_cast<double>(c.pausedFtAccum));
        v += lockstepOffset(c, af, 10000000.0);
    }
    const uint64_t absFt = mStartVirtFt + static_cast<uint64_t>(v > 0.0 ? v : 0.0);
    return monotonicClamp<uint64_t>(mLastFt, absFt);
}

uint64_t VirtualClock::computeVirtualTick64() const noexcept {
    ClockCore c;
    readCore(c);
    const uint64_t now = realTick64();
    double v = c.virtTickAnchor;
    if (!c.frameStepMode) {
        const uint64_t dt = now > c.realTickAnchor ? (now - c.realTickAnchor) : 0;
        v += static_cast<double>(dt) * c.timeScale;
    } else {
        const double at = activeRealDelta(c, static_cast<double>(now), static_cast<double>(c.realTickAnchor),
                                          static_cast<double>(c.pauseStartTick), static_cast<double>(c.pausedTickAccum));
        v += lockstepOffset(c, at, 1000.0);
    }
    return monotonicClamp<uint64_t>(mLastTick, static_cast<uint64_t>(v));
}

ClockSnapshot VirtualClock::snapshot() const {
    ClockSnapshot s{};
    AcquireSRWLockShared(&mLock);
    s.timeScale        = mCore.timeScale;
    s.frameStepMode    = mCore.frameStepMode;
    s.stepFps          = mCore.stepFps;
    s.watchdogMs       = mCore.watchdogMs;
    s.lockstepFrame    = mLockstepFrame;
    s.watchdogTriggers = mWatchdogTriggers;
    s.hooksActive      = mHooksInstalled;
    ReleaseSRWLockShared(&mLock);
    const int64_t vq = computeVirtualQpc();
    s.virtualSec = mQpcFreq > 0 ? static_cast<double>(vq - mStartVirtQpc) / static_cast<double>(mQpcFreq) : 0.0;
    s.realSec    = realTimeSec();
    return s;
}

BOOL WINAPI VirtualClock::hookedQueryPerformanceCounter(LARGE_INTEGER* lpPerformanceCount) {
    if (!lpPerformanceCount) return FALSE;
    lpPerformanceCount->QuadPart = VirtualClock::instance().computeVirtualQpc();
    return TRUE;
}

void WINAPI VirtualClock::hookedGetSystemTimeAsFileTime(LPFILETIME lpSystemTimeAsFileTime) {
    if (!lpSystemTimeAsFileTime) return;
    *lpSystemTimeAsFileTime = u64ToFileTime(VirtualClock::instance().computeVirtualFileTime(false));
}

void WINAPI VirtualClock::hookedGetSystemTimePreciseAsFileTime(LPFILETIME lpSystemTimeAsFileTime) {
    if (!lpSystemTimeAsFileTime) return;
    *lpSystemTimeAsFileTime = u64ToFileTime(VirtualClock::instance().computeVirtualFileTime(true));
}

ULONGLONG WINAPI VirtualClock::hookedGetTickCount64() {
    return static_cast<ULONGLONG>(VirtualClock::instance().computeVirtualTick64());
}

DWORD WINAPI VirtualClock::hookedGetTickCount() {
    return static_cast<DWORD>(VirtualClock::instance().computeVirtualTick64() & 0xFFFFFFFFULL);
}

DWORD WINAPI VirtualClock::hookedGetTickCountK32() {
    return static_cast<DWORD>(VirtualClock::instance().computeVirtualTick64() & 0xFFFFFFFFULL);
}

DWORD WINAPI VirtualClock::hookedTimeGetTime() {
    return static_cast<DWORD>(VirtualClock::instance().computeVirtualTick64() & 0xFFFFFFFFULL);
}

} // namespace nemc_cinema::hook
