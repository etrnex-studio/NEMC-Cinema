#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>

#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

#include "../common/json_mini.hpp"
#include "../common/protocol.hpp"
#include "media_probe.hpp"

using namespace nemc_cinema;

namespace {

using IsReadyFn  = BOOL(WINAPI*)();
using ShutdownFn = void(WINAPI*)();

LRESULT CALLBACK testWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    return DefWindowProcW(hwnd, msg, wp, lp);
}

bool callPipe(uint32_t pid, const std::string& method, const std::string& paramsJson, json::Value& out) {
    const std::wstring pipeName = proto::makePipeNameW(pid);
    HANDLE pipe = INVALID_HANDLE_VALUE;
    for (int i = 0; i < 60; ++i) {
        pipe = CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
        if (pipe != INVALID_HANDLE_VALUE) break;
        Sleep(50);
    }
    if (pipe == INVALID_HANDLE_VALUE) {
        std::cerr << "[FAIL] Could not connect to pipe (err=" << GetLastError() << ")\n";
        return false;
    }

    std::string req = "{\"method\":" + json::escapeString(method) + ",\"params\":" + paramsJson + "}\n";
    DWORD written = 0;
    if (!WriteFile(pipe, req.data(), static_cast<DWORD>(req.size()), &written, nullptr) || written != req.size()) {
        CloseHandle(pipe);
        std::cerr << "[FAIL] WriteFile to pipe failed\n";
        return false;
    }

    std::string resp;
    char buf[4096];
    DWORD readBytes = 0;
    while (ReadFile(pipe, buf, sizeof(buf), &readBytes, nullptr) && readBytes > 0) {
        resp.append(buf, static_cast<size_t>(readBytes));
        size_t nl = resp.find('\n');
        if (nl != std::string::npos) {
            resp.resize(nl);
            break;
        }
    }
    CloseHandle(pipe);

    if (!json::parse(resp, out) || !out.isObject()) {
        std::cerr << "[FAIL] Invalid JSON response: " << resp << "\n";
        return false;
    }
    return true;
}

uint64_t ftToU64(const FILETIME& ft) {
    return (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | static_cast<uint64_t>(ft.dwLowDateTime);
}

void renderColorPresent(ID3D11Device* dev, ID3D11DeviceContext* ctx, IDXGISwapChain* sc, const float color[4]) {
    ID3D11Texture2D* bb = nullptr;
    if (FAILED(sc->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&bb))) || !bb) return;
    ID3D11RenderTargetView* rtv = nullptr;
    if (SUCCEEDED(dev->CreateRenderTargetView(bb, nullptr, &rtv)) && rtv) {
        ctx->ClearRenderTargetView(rtv, color);
        rtv->Release();
    }
    bb->Release();
    sc->Present(0, 0);
}

void renderColorPresent1(ID3D11Device* dev, ID3D11DeviceContext* ctx, IDXGISwapChain1* sc1, const float color[4]) {
    ID3D11Texture2D* bb = nullptr;
    if (FAILED(sc1->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&bb))) || !bb) return;
    ID3D11RenderTargetView* rtv = nullptr;
    if (SUCCEEDED(dev->CreateRenderTargetView(bb, nullptr, &rtv)) && rtv) {
        ctx->ClearRenderTargetView(rtv, color);
        rtv->Release();
    }
    bb->Release();
    DXGI_PRESENT_PARAMETERS pp{};
    sc1->Present1(0, 0, &pp);
}

bool createFlipSwapChain1(
    HWND hwnd,
    UINT w,
    UINT h,
    DXGI_FORMAT fmt,
    ID3D11Device** outDev,
    ID3D11DeviceContext** outCtx,
    IDXGISwapChain1** outSc1
) {
    D3D_FEATURE_LEVEL fl{};
    HRESULT hr = D3D11CreateDevice(
        nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0,
        nullptr, 0, D3D11_SDK_VERSION,
        outDev, &fl, outCtx
    );
    if (FAILED(hr)) {
        hr = D3D11CreateDevice(
            nullptr, D3D_DRIVER_TYPE_WARP, nullptr, 0,
            nullptr, 0, D3D11_SDK_VERSION,
            outDev, &fl, outCtx
        );
    }
    if (FAILED(hr) || !*outDev || !*outCtx) return false;

    IDXGIDevice* dxgiDev = nullptr;
    IDXGIAdapter* adapter = nullptr;
    IDXGIFactory2* factory2 = nullptr;
    bool ok = false;
    if (SUCCEEDED((*outDev)->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDev))) && dxgiDev) {
        if (SUCCEEDED(dxgiDev->GetAdapter(&adapter)) && adapter) {
            if (SUCCEEDED(adapter->GetParent(__uuidof(IDXGIFactory2), reinterpret_cast<void**>(&factory2))) && factory2) {
                DXGI_SWAP_CHAIN_DESC1 sd{};
                sd.Width              = w;
                sd.Height             = h;
                sd.Format             = fmt;
                sd.SampleDesc.Count   = 1;
                sd.BufferUsage        = DXGI_USAGE_RENDER_TARGET_OUTPUT;
                sd.BufferCount        = 2;
                sd.SwapEffect         = DXGI_SWAP_EFFECT_FLIP_DISCARD;
                if (SUCCEEDED(factory2->CreateSwapChainForHwnd(*outDev, hwnd, &sd, nullptr, nullptr, outSc1)) && *outSc1) {
                    ok = true;
                }
                factory2->Release();
            }
            adapter->Release();
        }
        dxgiDev->Release();
    }
    if (!ok) {
        if (*outCtx) { (*outCtx)->Release(); *outCtx = nullptr; }
        if (*outDev) { (*outDev)->Release(); *outDev = nullptr; }
    }
    return ok;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    std::wstring hookDllPath = L"nemc_cinema_hook.dll";
    std::string outDir = ".";
    if (argc >= 2) hookDllPath = argv[1];
    if (argc >= 3) {
        int needed = WideCharToMultiByte(CP_UTF8, 0, argv[2], -1, nullptr, 0, nullptr, nullptr);
        outDir.resize(static_cast<size_t>(needed > 0 ? needed - 1 : 0));
        if (needed > 1) {
            WideCharToMultiByte(CP_UTF8, 0, argv[2], -1, outDir.data(), needed, nullptr, nullptr);
        }
    }

    std::cout << "[INFO] Loading hook DLL: " << std::filesystem::path(hookDllPath).string() << "\n";
    HMODULE hHook = LoadLibraryW(hookDllPath.c_str());
    if (!hHook) {
        std::cerr << "[FAIL] LoadLibraryW failed (err=" << GetLastError() << ")\n";
        return 1;
    }

    auto isReady  = reinterpret_cast<IsReadyFn>(GetProcAddress(hHook, "NemcCinemaHookIsReady"));
    auto shutdown = reinterpret_cast<ShutdownFn>(GetProcAddress(hHook, "NemcCinemaHookShutdown"));
    if (!isReady || !shutdown) {
        std::cerr << "[FAIL] Missing exported test helpers\n";
        return 1;
    }

    for (int i = 0; i < 100 && !isReady(); ++i) {
        Sleep(25);
    }
    if (!isReady()) {
        std::cerr << "[FAIL] Hook DLL did not become ready\n";
        return 1;
    }
    std::cout << "[PASS] Hook DLL initialized & ready\n";

    const uint32_t pid = GetCurrentProcessId();

    WNDCLASSEXW wc{};
    wc.cbSize        = sizeof(wc);
    wc.lpfnWndProc   = testWndProc;
    wc.hInstance     = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"NEMCCinemaSmokeTestWnd";
    RegisterClassExW(&wc);

    HWND hwnd = CreateWindowExW(0, wc.lpszClassName, L"SmokeTest", WS_OVERLAPPEDWINDOW,
                                0, 0, 320, 180, nullptr, nullptr, wc.hInstance, nullptr);
    if (!hwnd) {
        std::cerr << "[FAIL] CreateWindowExW failed\n";
        return 1;
    }

    // Create Flip-Model IDXGISwapChain1 with DXGI_FORMAT_B8G8R8A8_UNORM first (BGRA)
    ID3D11Device*        dev = nullptr;
    ID3D11DeviceContext* ctx = nullptr;
    IDXGISwapChain1*     sc1 = nullptr;
    if (!createFlipSwapChain1(hwnd, 320, 180, DXGI_FORMAT_B8G8R8A8_UNORM, &dev, &ctx, &sc1)) {
        std::cerr << "[FAIL] createFlipSwapChain1(BGRA) failed\n";
        return 1;
    }

    const float pureRed[4] = {0.92f, 0.06f, 0.06f, 1.0f};
    renderColorPresent1(dev, ctx, sc1, pureRed);
    renderColorPresent1(dev, ctx, sc1, pureRed);

    // Test 1: Pipe status & backend switch check (BGRA + Flip-Model Present1)
    json::Value st;
    if (!callPipe(pid, "cinema_status", "{}", st) || !st.getBool("ok") ||
        st.getString("backend") != "d3d11" || st.getString("pixelFormat") != "bgra" ||
        !st.getBool("d3d11Available") || st.getInt("width") != 320 || st.getInt("height") != 180) {
        std::cerr << "[FAIL] Unexpected status: " << json::dump(st) << "\n";
        return 1;
    }
    std::cout << "[PASS] Flip-Model Present1 BGRA status: " << json::dump(st) << "\n";

    // Test backend switcher: d3d11 -> auto
    {
        json::Value r;
        if (!callPipe(pid, "cinema_set_capture_backend", "{\"backend\":\"d3d11\"}", r) ||
            !r.getBool("ok") || r.getString("preferredBackend") != "d3d11" || r.getString("backend") != "d3d11") {
            std::cerr << "[FAIL] cinema_set_capture_backend(d3d11) failed: " << json::dump(r) << "\n";
            return 1;
        }
        if (!callPipe(pid, "cinema_set_capture_backend", "{\"backend\":\"auto\"}", r) ||
            !r.getBool("ok") || r.getString("preferredBackend") != "auto") {
            std::cerr << "[FAIL] cinema_set_capture_backend(auto) failed: " << json::dump(r) << "\n";
            return 1;
        }
        std::cout << "[PASS] cinema_set_capture_backend (d3d11 <-> auto) verified\n";
    }

    // Test 2: Virtual Clock Monotonicity & Scaling (QPC, FileTime, GetTickCount64, GetTickCount, winmm!timeGetTime)
    {
        using TimeGetTimeFn = DWORD(WINAPI*)();
        HMODULE winmm = LoadLibraryW(L"winmm.dll");
        auto pTimeGetTime = winmm ? reinterpret_cast<TimeGetTimeFn>(GetProcAddress(winmm, "timeGetTime")) : nullptr;

        // Trigger lazy winmm!timeGetTime hook registration
        json::Value dummy;
        callPipe(pid, "cinema_status", "{}", dummy);

        LARGE_INTEGER freq{}, prevQpc{}, curQpc{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&prevQpc);
        FILETIME prevFt{}, curFt{};
        GetSystemTimePreciseAsFileTime(&prevFt);
        ULONGLONG prevTick64 = GetTickCount64();
        DWORD     prevTick32 = GetTickCount();
        DWORD     prevTgt    = pTimeGetTime ? pTimeGetTime() : 0;

        const double scales[] = {0.25, 2.0, 0.1, 4.0, 1.0};
        for (double s : scales) {
            json::Value r;
            if (!callPipe(pid, "cinema_set_time_scale", "{\"scale\":" + std::to_string(s) + "}", r) ||
                !r.getBool("ok")) {
                std::cerr << "[FAIL] set_time_scale failed\n";
                return 1;
            }
            for (int k = 0; k < 20; ++k) {
                Sleep(2);
                QueryPerformanceCounter(&curQpc);
                GetSystemTimePreciseAsFileTime(&curFt);
                FILETIME sysFt{};
                GetSystemTimeAsFileTime(&sysFt);
                ULONGLONG curTick64 = GetTickCount64();
                DWORD     curTick32 = GetTickCount();
                DWORD     curTgt    = pTimeGetTime ? pTimeGetTime() : 0;

                if (curQpc.QuadPart < prevQpc.QuadPart ||
                    ftToU64(curFt) < ftToU64(prevFt) || ftToU64(sysFt) < ftToU64(curFt) ||
                    curTick64 < prevTick64 ||
                    static_cast<int32_t>(curTick32 - prevTick32) < 0 ||
                    (pTimeGetTime && static_cast<int32_t>(curTgt - prevTgt) < 0)) {
                    std::cerr << "[FAIL] Virtual clock went backwards!\n";
                    return 1;
                }
                prevQpc    = curQpc;
                prevFt     = sysFt;
                prevTick64 = curTick64;
                prevTick32 = curTick32;
                prevTgt    = curTgt;
            }
        }

        // Verify 0.25x scaling across QPC, GetTickCount, and timeGetTime
        json::Value r;
        callPipe(pid, "cinema_set_time_scale", "{\"scale\":0.25}", r);
        LARGE_INTEGER q0{}, q1{};
        QueryPerformanceCounter(&q0);
        DWORD tc0  = GetTickCount();
        DWORD tgt0 = pTimeGetTime ? pTimeGetTime() : 0;
        Sleep(160);
        QueryPerformanceCounter(&q1);
        DWORD tc1  = GetTickCount();
        DWORD tgt1 = pTimeGetTime ? pTimeGetTime() : 0;
        double virtElapsed025 = static_cast<double>(q1.QuadPart - q0.QuadPart) / static_cast<double>(freq.QuadPart);
        DWORD  tcDelta025     = tc1 - tc0;
        DWORD  tgtDelta025    = pTimeGetTime ? (tgt1 - tgt0) : 0;

        // Verify 2.0x scaling across QPC, GetTickCount, and timeGetTime
        callPipe(pid, "cinema_set_time_scale", "{\"scale\":2.0}", r);
        QueryPerformanceCounter(&q0);
        tc0  = GetTickCount();
        tgt0 = pTimeGetTime ? pTimeGetTime() : 0;
        Sleep(120);
        QueryPerformanceCounter(&q1);
        tc1  = GetTickCount();
        tgt1 = pTimeGetTime ? pTimeGetTime() : 0;
        double virtElapsed200 = static_cast<double>(q1.QuadPart - q0.QuadPart) / static_cast<double>(freq.QuadPart);
        DWORD  tcDelta200     = tc1 - tc0;
        DWORD  tgtDelta200    = pTimeGetTime ? (tgt1 - tgt0) : 0;

        callPipe(pid, "cinema_set_time_scale", "{\"scale\":1.0}", r);
        if (virtElapsed025 > 0.09 || tcDelta025 > 90 || (pTimeGetTime && tgtDelta025 > 90) ||
            virtElapsed200 < 0.18 || tcDelta200 < 170 || (pTimeGetTime && tgtDelta200 < 170)) {
            std::cerr << "[FAIL] Clock scaling mismatch: 0.25x(qpc=" << virtElapsed025 << "s, tc=" << tcDelta025
                      << "ms, tgt=" << tgtDelta025 << "ms), 2.0x(qpc=" << virtElapsed200 << "s, tc=" << tcDelta200
                      << "ms, tgt=" << tgtDelta200 << "ms)\n";
            return 1;
        }
        std::cout << "[PASS] Virtual clock monotonicity & scaling (QPC + FileTime + Tick64 + GetTickCount + timeGetTime) "
                  << "verified: 0.25x=" << tcDelta025 << "ms/" << tgtDelta025 << "ms, 2.0x=" << tcDelta200
                  << "ms/" << tgtDelta200 << "ms\n";
    }

    // Test 3: Flip-Model Present1 BGRA pure-red paced capture + verify backend switch rejected while recording
    const std::string mp4BgraRed = (std::filesystem::path(outDir) / "smoke_d3d11_bgra_red.mp4").string();
    {
        json::Value startArgs = json::Value::makeObject();
        startArgs["outputPath"]     = json::Value::makeString(mp4BgraRed);
        startArgs["fps"]            = json::Value::makeInt(30);
        startArgs["codec"]          = json::Value::makeString("h264_nvenc");
        startArgs["crf"]            = json::Value::makeInt(16);
        startArgs["captureBackend"] = json::Value::makeString("d3d11");

        json::Value r;
        if (!callPipe(pid, "cinema_start_capture", json::dump(startArgs), r) || !r.getBool("ok") ||
            r.getString("pixelFormat") != "bgra") {
            std::cerr << "[FAIL] BGRA start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        // Switching backend while recording must be cleanly rejected
        json::Value rej;
        if (!callPipe(pid, "cinema_set_capture_backend", "{\"backend\":\"opengl\"}", rej) || rej.getBool("ok")) {
            std::cerr << "[FAIL] Expected backend switch rejection while recording: " << json::dump(rej) << "\n";
            return 1;
        }

        const ULONGLONG t0 = GetTickCount64();
        int renders = 0;
        while (GetTickCount64() - t0 < 1000) {
            renderColorPresent1(dev, ctx, sc1, pureRed);
            ++renders;
            Sleep(10);
        }

        json::Value stopRes;
        std::atomic<bool> stopping{true};
        bool stopOk = false;
        std::thread stopper([&]() {
            stopOk = callPipe(pid, "cinema_stop_capture", "{}", stopRes);
            stopping.store(false, std::memory_order_release);
        });
        while (stopping.load(std::memory_order_acquire)) {
            renderColorPresent1(dev, ctx, sc1, pureRed);
            Sleep(10);
        }
        stopper.join();
        const int64_t written = stopRes.getInt("framesWritten");
        if (!stopOk || !stopRes.getBool("ok") || written < 27 || written > 34 ||
            stopRes.getInt("bytes") <= 0 || stopRes.getInt("framesDropped") != 0) {
            std::cerr << "[FAIL] BGRA Flip-Model Present1 MP4 invalid: " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] D3D11 Flip-Model Present1 BGRA red MP4 captured: " << json::dump(stopRes) << "\n";
    }

    // Test 4: RenderDragon Windows DX11 native DXGI_FORMAT_R8G8B8A8_UNORM (RGBA) Flip-Model Present1 pure-red capture
    const std::string mp4RgbaRed = (std::filesystem::path(outDir) / "smoke_d3d11_rgba_red.mp4").string();
    {
        HRESULT rhr = sc1->ResizeBuffers(2, 640, 360, DXGI_FORMAT_R8G8B8A8_UNORM, 0);
        if (FAILED(rhr)) {
            std::cerr << "[FAIL] ResizeBuffers(640x360, R8G8B8A8_UNORM) failed (hr=" << rhr << ")\n";
            return 1;
        }
        renderColorPresent1(dev, ctx, sc1, pureRed);
        renderColorPresent1(dev, ctx, sc1, pureRed);

        json::Value r;
        if (!callPipe(pid, "cinema_status", "{}", r) || r.getInt("width") != 640 || r.getInt("height") != 360 ||
            r.getString("pixelFormat") != "rgba") {
            std::cerr << "[FAIL] Expected 640x360 pixelFormat=rgba after ResizeBuffers, got: " << json::dump(r) << "\n";
            return 1;
        }
        std::cout << "[PASS] ResizeBuffers -> 640x360 R8G8B8A8_UNORM (pixelFormat=rgba) verified\n";

        constexpr int kSteps = 15;
        json::Value startArgs = json::Value::makeObject();
        startArgs["outputPath"] = json::Value::makeString(mp4RgbaRed);
        startArgs["fps"]        = json::Value::makeInt(30);
        startArgs["codec"]      = json::Value::makeString("libx264");
        startArgs["crf"]        = json::Value::makeInt(16);
        startArgs["frameStep"]  = json::Value::makeBool(true);
        startArgs["maxFrames"]  = json::Value::makeInt(kSteps);
        if (!callPipe(pid, "cinema_start_capture", json::dump(startArgs), r) || !r.getBool("ok") ||
            r.getString("pixelFormat") != "rgba") {
            std::cerr << "[FAIL] RGBA lockstep start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        LARGE_INTEGER freq{}, f0{}, f2{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&f0);

        for (int i = 0; i < kSteps; ++i) {
            renderColorPresent1(dev, ctx, sc1, pureRed);
            Sleep(2);
        }

        QueryPerformanceCounter(&f2);
        double steppedSec = static_cast<double>(f2.QuadPart - f0.QuadPart) / static_cast<double>(freq.QuadPart);

        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] RGBA lockstep stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);

        if (stopRes.getInt("framesWritten") != kSteps || stopRes.getInt("bytes") <= 0 ||
            stopRes.getInt("framesDropped") != 0 || std::fabs(steppedSec - 0.5) > 0.025) {
            std::cerr << "[FAIL] RGBA lockstep mismatch (virtAdvance=" << steppedSec << "s): " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] D3D11 Flip-Model Present1 RGBA lockstep red MP4 captured (exact " << kSteps
                  << " frames, virtAdvance=" << steppedSec << "s): " << json::dump(stopRes) << "\n";
    }

    // Test 5: D3D11 in-process VRAM zero-copy NVENC (shared NT-handle textures + shared ID3D11Fence)
    const std::string mp4Zc = (std::filesystem::path(outDir) / "zc_d3d11_rgba_h264_20f.mp4").string();
    {
        constexpr int kZcFrames = 20;
        json::Value r;
        if (!callPipe(pid, "cinema_framestep_mode", "{\"enabled\":true,\"fps\":30,\"watchdogMs\":1500}", r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] ZC D3D11 framestep_mode failed\n";
            return 1;
        }
        json::Value args = json::Value::makeObject();
        args["outputPath"]      = json::Value::makeString(mp4Zc);
        args["fps"]             = json::Value::makeInt(30);
        args["codec"]           = json::Value::makeString("h264_nvenc");
        args["frameStep"]       = json::Value::makeBool(true);
        args["maxFrames"]       = json::Value::makeInt(kZcFrames);
        args["capturePipeline"] = json::Value::makeString("nvenc_zerocopy");
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok") ||
            r.getString("activePipeline") != "nvenc_zerocopy") {
            std::cerr << "[FAIL] ZC D3D11 start_capture: " << json::dump(r) << "\n";
            return 1;
        }
        for (int i = 0; i < kZcFrames + 3; ++i) {
            renderColorPresent1(dev, ctx, sc1, pureRed);
        }
        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] ZC D3D11 stop_capture: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);
        if (stopRes.getString("activePipeline") != "nvenc_zerocopy" || stopRes.getInt("framesWritten") != kZcFrames ||
            stopRes.getInt("framesDropped") != 0 || !stopRes.getBool("maxFramesReached")) {
            std::cerr << "[FAIL] ZC D3D11 capture mismatch: " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] Zero-copy D3D11 RGBA H.264 lockstep " << kZcFrames << "/" << kZcFrames << ": "
                  << json::dump(stopRes) << "\n";
        if (!test::checkVideo(mp4Zc, kZcFrames, 30, 640, 360, "ZC D3D11 RGBA") ||
            !test::checkPixel(mp4Zc, 10, 320, 180, 235, 15, 15, 6, "ZC D3D11 color fidelity")) {
            return 1;
        }
    }

    // Also confirm regular IDXGISwapChain::Present still works cleanly
    renderColorPresent(dev, ctx, sc1, pureRed);

    ctx->Release();
    dev->Release();
    sc1->Release();
    DestroyWindow(hwnd);
    UnregisterClassW(wc.lpszClassName, wc.hInstance);

    shutdown();
    FreeLibrary(hHook);
    std::cout << "[PASS] All RenderDragon D3D11 (BGRA + RGBA + Present1 + Backend Switch) smoke tests succeeded!\n";
    return 0;
}
