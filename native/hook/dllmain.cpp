#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <MinHook.h>

#include <atomic>

#include "audio_capture.hpp"
#include "dxgi_capture.hpp"
#include "fmod_capture.hpp"
#include "pipe_server.hpp"
#include "virtual_clock.hpp"

namespace {

HMODULE           gSelfModule = nullptr;
HANDLE            gInitDoneEvent = nullptr;
std::atomic<bool> gInitStarted{false};
std::atomic<bool> gReady{false};
std::atomic<bool> gShuttingDown{false};

void initializeAll() {
    if (gInitStarted.exchange(true, std::memory_order_acq_rel)) {
        return;
    }
    MH_STATUS st = MH_Initialize();
    if (st != MH_OK && st != MH_ERROR_ALREADY_INITIALIZED) {
        if (gInitDoneEvent) SetEvent(gInitDoneEvent);
        return;
    }

    nemc_cinema::hook::VirtualClock::instance().installHooks();
    nemc_cinema::hook::DxgiCapture::instance().installHooks();
    nemc_cinema::hook::FmodCapture::instance().installHooks();
    nemc_cinema::hook::PipeServer::instance().start();
    gReady.store(true, std::memory_order_release);
    if (gInitDoneEvent) SetEvent(gInitDoneEvent);
}

void shutdownAll() {
    if (gShuttingDown.exchange(true, std::memory_order_acq_rel)) {
        return;
    }
    if (gInitDoneEvent) {
        WaitForSingleObject(gInitDoneEvent, 3000);
    }
    if (!gInitStarted.load(std::memory_order_acquire)) {
        return;
    }
    gReady.store(false, std::memory_order_release);

    nemc_cinema::hook::PipeServer::instance().stop();
    nemc_cinema::hook::FmodCapture::instance().removeHooks();
    nemc_cinema::hook::AudioCapture::instance().stopCapture();
    nemc_cinema::hook::DxgiCapture::instance().removeHooks();
    nemc_cinema::hook::VirtualClock::instance().removeHooks();
    MH_Uninitialize();
}

DWORD WINAPI initThreadProc(LPVOID) {
    initializeAll();
    return 0;
}

} // namespace

// Exported helpers for smoke testing or explicit lifecycle control when loaded via LoadLibraryW.
extern "C" __declspec(dllexport) BOOL WINAPI NemcCinemaHookIsReady() {
    return gReady.load(std::memory_order_acquire) ? TRUE : FALSE;
}

extern "C" __declspec(dllexport) void WINAPI NemcCinemaHookShutdown() {
    shutdownAll();
}

BOOL APIENTRY DllMain(HMODULE hModule, DWORD reason, LPVOID lpReserved) {
    switch (reason) {
    case DLL_PROCESS_ATTACH: {
        gSelfModule = hModule;
        DisableThreadLibraryCalls(hModule);
        // Never do heavy D3D11/MinHook/Pipe initialization inside loader lock!
        gInitDoneEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        HANDLE initThread = CreateThread(nullptr, 0, &initThreadProc, nullptr, 0, nullptr);
        if (initThread) {
            CloseHandle(initThread);
        } else if (gInitDoneEvent) {
            SetEvent(gInitDoneEvent);
        }
        break;
    }

    case DLL_PROCESS_DETACH:
        // Never wait on/join worker threads under the OS loader lock (can deadlock on FreeLibrary).
        // Explicit callers should invoke NemcCinemaHookShutdown() before FreeLibrary().
        gReady.store(false, std::memory_order_release);
        break;
    default:
        break;
    }
    return TRUE;
}
