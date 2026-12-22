#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <atomic>
#include <string>

namespace nemc_cinema::hook {

class PipeServer {
public:
    static PipeServer& instance();

    bool start();
    void stop();

    // Exposed for in-process testing as well as pipe dispatch.
    std::string handleRequestJson(const std::string& requestLine);

private:
    PipeServer() = default;

    static DWORD WINAPI acceptThreadProc(LPVOID param);
    static DWORD WINAPI clientThreadProc(LPVOID param);

    void acceptLoop();
    void handleClient(HANDLE pipe);

    std::atomic<bool> mRunning{false};
    std::atomic<int>  mActiveClients{0};
    std::atomic<int>  mLastAudioBackend{0}; // 0=none, 1=fmod, 2=wasapi
    HANDLE            mStopEvent    = nullptr;
    HANDLE            mAcceptThread = nullptr;
    std::wstring      mPipeName;
};

} // namespace nemc_cinema::hook
