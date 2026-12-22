#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <atomic>
#include <cstdint>

namespace nemc_cinema::hook {

struct ClockSnapshot {
    double   timeScale        = 1.0;
    bool     frameStepMode    = false; // true = lockstep fixed-timestep mode
    double   stepFps          = 60.0;
    double   watchdogMs       = 500.0;
    uint64_t lockstepFrame    = 0;
    uint64_t watchdogTriggers = 0;
    double   virtualSec       = 0.0;
    double   realSec          = 0.0;
    bool     hooksActive      = false;
};

class VirtualClock {
public:
    static VirtualClock& instance();

    // Must be called after MH_Initialize().
    bool installHooks();
    void removeHooks();

    // Lazily hooks winmm.dll!timeGetTime if winmm.dll is loaded in the process (never calls LoadLibraryW).
    void ensureWinmmHook();

    double setTimeScale(double scale);
    // watchdogMs <= 0 keeps current watchdog threshold (or defaults to 500ms when enabling lockstep).
    void   setFrameStepMode(bool enabled, double fps, double watchdogMs = 0.0);
    double setWatchdogMs(double watchdogMs);
    void   resetWatchdogTriggers();

    // Pause lockstep watchdog elapsed measurement while our own capture readback/fence/queue runs.
    void   beginCapturePause() noexcept;
    void   endCapturePause() noexcept;

    // Lockstep mode: flows up to +1/fps between swaps, holds up to watchdogMs (excluding paused capture I/O),
    // and snaps monotonically to t0 + (N + frames) / fps on each swap.
    void   advanceStep(int frames);

    ClockSnapshot snapshot() const;

    // Lock-free hot-path check for 300+ FPS swap hooks.
    bool     isFrameStepMode() const noexcept { return mFrameStepModeAtomic.load(std::memory_order_acquire); }

    // Monotonic virtual seconds since hook init (safe to call from render/pipe threads).
    double   virtualTimeSec() const noexcept;

    // Unhooked real wall-clock helpers (safe even in lockstep / slowmo modes).
    int64_t  realQpc() const noexcept;
    int64_t  qpcFrequency() const noexcept;
    uint64_t realTick64() const noexcept;
    double   realTimeSec() const noexcept;

private:
    VirtualClock() = default;

    // All state read by the hot-path clock hooks. Writers mutate it under mLock AND bump mSeq odd->even
    // (SeqLock), so the 7 hooked readers never take a lock.
    struct ClockCore {
        double   timeScale       = 1.0;
        bool     frameStepMode   = false;
        double   stepFps         = 60.0;
        double   watchdogMs      = 500.0;

        // Capture-pause state (excludes our own readback/fence/queue latency from lockstep watchdog)
        int      pauseDepth      = 0;
        int64_t  pauseStartQpc   = 0;
        uint64_t pauseStartFt    = 0;
        uint64_t pauseStartTick  = 0;
        int64_t  pausedQpcAccum  = 0;
        uint64_t pausedFtAccum   = 0;
        uint64_t pausedTickAccum = 0;

        int64_t  realQpcAnchor   = 0;
        double   virtQpcAnchor   = 0.0;
        uint64_t realFtAnchor    = 0;
        double   virtFtAnchor    = 0.0;
        uint64_t realTickAnchor  = 0;
        double   virtTickAnchor  = 0.0;
    };

    static BOOL      WINAPI hookedQueryPerformanceCounter(LARGE_INTEGER* lpPerformanceCount);
    static void      WINAPI hookedGetSystemTimeAsFileTime(LPFILETIME lpSystemTimeAsFileTime);
    static void      WINAPI hookedGetSystemTimePreciseAsFileTime(LPFILETIME lpSystemTimeAsFileTime);
    static ULONGLONG WINAPI hookedGetTickCount64();
    static DWORD     WINAPI hookedGetTickCount();
    static DWORD     WINAPI hookedGetTickCountK32();
    static DWORD     WINAPI hookedTimeGetTime();

    // Lock-free readers (SeqLock snapshot + atomic monotonic clamp).
    void     readCore(ClockCore& out) const noexcept;
    int64_t  computeVirtualQpc() const noexcept;
    uint64_t computeVirtualFileTime(bool precise) const noexcept;
    uint64_t computeVirtualTick64() const noexcept;

    // Writers (caller holds mLock exclusively).
    void     seqWriteBegin() noexcept;
    void     seqWriteEnd() noexcept;
    void     reanchorLocked() noexcept;

    static double activeRealDelta(const ClockCore& c, double realNow, double realAnchor, double pauseStart,
                                  double pausedAccum) noexcept;
    static double lockstepOffset(const ClockCore& c, double activeRealElapsedUnits, double unitsPerSec) noexcept;

    uint64_t readRealFileTime(bool precise) const noexcept;

    mutable SRWLOCK   mLock     = SRWLOCK_INIT;
    mutable SRWLOCK   mHookLock = SRWLOCK_INIT;

    bool              mHooksInstalled = false;
    int64_t           mQpcFreq        = 10000000;
    int64_t           mStartRealQpc   = 0;
    int64_t           mStartVirtQpc   = 0;
    uint64_t          mStartVirtFt    = 0;

    ClockCore                     mCore{};
    std::atomic<uint64_t>         mSeq{0};
    std::atomic<bool>             mFrameStepModeAtomic{false};

    // Writer-only lockstep state (advanceStep / snapshot under mLock).
    // Lockstep fixed-timestep origin (t0) and frame index N: virtual = t0 + N / stepFps
    uint64_t mLockstepFrame    = 0;
    uint64_t mWatchdogTriggers = 0;
    double   mLockstepBaseQpc  = 0.0;
    double   mLockstepBaseFt   = 0.0;
    double   mLockstepBaseTick = 0.0;

    // Strict monotonic guards shared by all readers (atomic CAS max).
    mutable std::atomic<int64_t>  mLastQpc{0};
    mutable std::atomic<uint64_t> mLastFt{0};
    mutable std::atomic<uint64_t> mLastTick{0};

    void*    mTargetQpc         = nullptr;
    void*    mTargetSysFt       = nullptr;
    void*    mTargetPrecFt      = nullptr;
    void*    mTargetTick64      = nullptr;
    void*    mTargetTick32      = nullptr;
    void*    mTargetTick32K32   = nullptr;
    void*    mTargetTimeGetTime = nullptr;
};

class ScopedCapturePause {
public:
    ScopedCapturePause() noexcept  { VirtualClock::instance().beginCapturePause(); }
    ~ScopedCapturePause() noexcept { VirtualClock::instance().endCapturePause(); }
    ScopedCapturePause(const ScopedCapturePause&) = delete;
    ScopedCapturePause& operator=(const ScopedCapturePause&) = delete;
};

} // namespace nemc_cinema::hook
