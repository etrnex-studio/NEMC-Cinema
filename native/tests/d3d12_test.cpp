#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_4.h>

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

LRESULT CALLBACK d3d12WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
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

struct D3D12App {
    ID3D12Device*              dev         = nullptr;
    ID3D12CommandQueue*        queue       = nullptr;
    IDXGISwapChain3*           sc3         = nullptr;
    ID3D12DescriptorHeap*      rtvHeap     = nullptr;
    UINT                       rtvDescSize = 0;
    ID3D12Resource*            rtvBufs[2]{};
    ID3D12CommandAllocator*    allocs[2]{};
    ID3D12GraphicsCommandList* cmdList     = nullptr;
    ID3D12Fence*               fence       = nullptr;
    HANDLE                     fenceEvent  = nullptr;
    uint64_t                   fenceVal    = 1;
    uint64_t                   bufFence[2]{};

    bool init(HWND hwnd, UINT w, UINT h, DXGI_FORMAT fmt) {
        if (FAILED(D3D12CreateDevice(nullptr, D3D_FEATURE_LEVEL_11_0, __uuidof(ID3D12Device),
                                     reinterpret_cast<void**>(&dev))) ||
            !dev) {
            return false;
        }

        D3D12_COMMAND_QUEUE_DESC qd{};
        qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
        if (FAILED(dev->CreateCommandQueue(&qd, __uuidof(ID3D12CommandQueue), reinterpret_cast<void**>(&queue))) ||
            !queue) {
            return false;
        }

        IDXGIFactory4* factory4 = nullptr;
        if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory4), reinterpret_cast<void**>(&factory4))) || !factory4) {
            return false;
        }

        DXGI_SWAP_CHAIN_DESC1 sd{};
        sd.Width            = w;
        sd.Height           = h;
        sd.Format           = fmt;
        sd.SampleDesc.Count = 1;
        sd.BufferUsage      = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        sd.BufferCount      = 2;
        sd.SwapEffect       = DXGI_SWAP_EFFECT_FLIP_DISCARD;

        IDXGISwapChain1* sc1 = nullptr;
        HRESULT hr = factory4->CreateSwapChainForHwnd(queue, hwnd, &sd, nullptr, nullptr, &sc1);
        factory4->Release();
        if (FAILED(hr) || !sc1) return false;

        hr = sc1->QueryInterface(__uuidof(IDXGISwapChain3), reinterpret_cast<void**>(&sc3));
        sc1->Release();
        if (FAILED(hr) || !sc3) return false;

        D3D12_DESCRIPTOR_HEAP_DESC hd{};
        hd.NumDescriptors = 2;
        hd.Type           = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
        if (FAILED(dev->CreateDescriptorHeap(&hd, __uuidof(ID3D12DescriptorHeap),
                                             reinterpret_cast<void**>(&rtvHeap)))) {
            return false;
        }
        rtvDescSize = dev->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_RTV);

        if (!createRtvs()) return false;

        for (UINT i = 0; i < 2; ++i) {
            if (FAILED(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, __uuidof(ID3D12CommandAllocator),
                                                   reinterpret_cast<void**>(&allocs[i])))) {
                return false;
            }
        }
        if (FAILED(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, allocs[0], nullptr,
                                          __uuidof(ID3D12GraphicsCommandList),
                                          reinterpret_cast<void**>(&cmdList)))) {
            return false;
        }
        cmdList->Close();

        if (FAILED(dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, __uuidof(ID3D12Fence),
                                    reinterpret_cast<void**>(&fence)))) {
            return false;
        }
        fenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        return fenceEvent != nullptr;
    }

    bool createRtvs() {
        D3D12_CPU_DESCRIPTOR_HANDLE h = rtvHeap->GetCPUDescriptorHandleForHeapStart();
        for (UINT i = 0; i < 2; ++i) {
            if (FAILED(sc3->GetBuffer(i, __uuidof(ID3D12Resource), reinterpret_cast<void**>(&rtvBufs[i])))) {
                return false;
            }
            dev->CreateRenderTargetView(rtvBufs[i], nullptr, h);
            h.ptr += rtvDescSize;
        }
        return true;
    }

    void releaseRtvs() {
        for (UINT i = 0; i < 2; ++i) {
            if (rtvBufs[i]) {
                rtvBufs[i]->Release();
                rtvBufs[i] = nullptr;
            }
        }
    }

    void waitGpu() {
        const uint64_t val = fenceVal++;
        queue->Signal(fence, val);
        if (fence->GetCompletedValue() < val) {
            fence->SetEventOnCompletion(val, fenceEvent);
            WaitForSingleObject(fenceEvent, 5000);
        }
    }

    bool resize(UINT w, UINT h, DXGI_FORMAT fmt) {
        waitGpu();
        releaseRtvs();
        HRESULT hr = sc3->ResizeBuffers(2, w, h, fmt, 0);
        if (FAILED(hr)) {
            std::cerr << "[FAIL] D3D12 ResizeBuffers failed hr=" << std::hex << hr << std::dec << "\n";
            return false;
        }
        return createRtvs();
    }

    void renderFrame(const float color[4], UINT syncInterval = 0, bool pipelined = false) {
        const UINT idx = sc3->GetCurrentBackBufferIndex();
        if (pipelined && bufFence[idx] > 0 && fence->GetCompletedValue() < bufFence[idx]) {
            fence->SetEventOnCompletion(bufFence[idx], fenceEvent);
            WaitForSingleObject(fenceEvent, 5000);
        }
        allocs[idx]->Reset();
        cmdList->Reset(allocs[idx], nullptr);

        D3D12_RESOURCE_BARRIER toRt{};
        toRt.Type                   = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
        toRt.Transition.pResource   = rtvBufs[idx];
        toRt.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
        toRt.Transition.StateBefore = D3D12_RESOURCE_STATE_PRESENT;
        toRt.Transition.StateAfter  = D3D12_RESOURCE_STATE_RENDER_TARGET;
        cmdList->ResourceBarrier(1, &toRt);

        D3D12_CPU_DESCRIPTOR_HANDLE rtvH = rtvHeap->GetCPUDescriptorHandleForHeapStart();
        rtvH.ptr += static_cast<SIZE_T>(idx) * rtvDescSize;
        cmdList->ClearRenderTargetView(rtvH, color, 0, nullptr);

        D3D12_RESOURCE_BARRIER toPres = toRt;
        toPres.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
        toPres.Transition.StateAfter  = D3D12_RESOURCE_STATE_PRESENT;
        cmdList->ResourceBarrier(1, &toPres);

        cmdList->Close();
        ID3D12CommandList* lists[1] = {cmdList};
        queue->ExecuteCommandLists(1, lists);

        DXGI_PRESENT_PARAMETERS pp{};
        sc3->Present1(syncInterval, 0, &pp);
        if (pipelined) {
            const uint64_t val = fenceVal++;
            queue->Signal(fence, val);
            bufFence[idx] = val;
        } else {
            waitGpu();
        }
    }

    void destroy() {
        if (queue && fence) waitGpu();
        releaseRtvs();
        if (cmdList)    { cmdList->Release();    cmdList    = nullptr; }
        for (UINT i = 0; i < 2; ++i) {
            if (allocs[i]) { allocs[i]->Release(); allocs[i] = nullptr; }
        }
        if (rtvHeap)    { rtvHeap->Release();    rtvHeap    = nullptr; }
        if (fence)      { fence->Release();      fence      = nullptr; }
        if (sc3)        { sc3->Release();        sc3        = nullptr; }
        if (queue)      { queue->Release();      queue      = nullptr; }
        if (dev)        { dev->Release();        dev        = nullptr; }
        if (fenceEvent) { CloseHandle(fenceEvent); fenceEvent = nullptr; }
    }
};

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

    WNDCLASSEXW wc{};
    wc.cbSize        = sizeof(wc);
    wc.lpfnWndProc   = d3d12WndProc;
    wc.hInstance     = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"NEMCCinemaD3D12TestWnd";
    RegisterClassExW(&wc);

    HWND hwnd = CreateWindowExW(0, wc.lpszClassName, L"D3D12Test", WS_OVERLAPPEDWINDOW,
                                0, 0, 320, 180, nullptr, nullptr, wc.hInstance, nullptr);
    if (!hwnd) {
        std::cerr << "[FAIL] CreateWindowExW failed\n";
        return 1;
    }

    D3D12App app;
    if (!app.init(hwnd, 320, 180, DXGI_FORMAT_R8G8B8A8_UNORM)) {
        std::cerr << "[FAIL] D3D12App::init failed\n";
        return 1;
    }

    HMODULE hHook = LoadLibraryW(hookDllPath.c_str());
    if (!hHook) {
        std::cerr << "[FAIL] LoadLibraryW failed (err=" << GetLastError() << ")\n";
        return 1;
    }
    auto isReady  = reinterpret_cast<IsReadyFn>(GetProcAddress(hHook, "NemcCinemaHookIsReady"));
    auto shutdown = reinterpret_cast<ShutdownFn>(GetProcAddress(hHook, "NemcCinemaHookShutdown"));
    for (int i = 0; i < 100 && isReady && !isReady(); ++i) Sleep(25);
    if (!isReady || !isReady()) {
        std::cerr << "[FAIL] Hook DLL did not become ready\n";
        return 1;
    }

    // Verify pure D3D12 process did NOT pull in d3d11.dll!
    if (GetModuleHandleW(L"d3d11.dll") != nullptr) {
        std::cerr << "[FAIL] d3d11.dll should NOT be loaded in a pure D3D12 process!\n";
        return 1;
    }
    std::cout << "[PASS] Pure D3D12 process did NOT load d3d11.dll\n";

    const uint32_t pid = GetCurrentProcessId();
    const float pureRed[4] = {0.92f, 0.06f, 0.06f, 1.0f};
    app.renderFrame(pureRed);
    app.renderFrame(pureRed);

    // Status + backend check
    json::Value st;
    if (!callPipe(pid, "cinema_status", "{}", st) || !st.getBool("ok") ||
        st.getString("backend") != "d3d12" || !st.getBool("d3d12Available") ||
        st.getString("pixelFormat") != "rgba" || st.getInt("width") != 320 || st.getInt("height") != 180) {
        std::cerr << "[FAIL] Unexpected D3D12 status: " << json::dump(st) << "\n";
        return 1;
    }
    std::cout << "[PASS] D3D12 status: " << json::dump(st) << "\n";

    // Switch backend explicitly to "d3d12"
    {
        json::Value r;
        if (!callPipe(pid, "cinema_set_capture_backend", "{\"backend\":\"d3d12\"}", r) ||
            !r.getBool("ok") || r.getString("preferredBackend") != "d3d12" || r.getString("backend") != "d3d12") {
            std::cerr << "[FAIL] cinema_set_capture_backend(d3d12) failed: " << json::dump(r) << "\n";
            return 1;
        }
        std::cout << "[PASS] cinema_set_capture_backend(d3d12) verified\n";
    }

    // Test 1: D3D12 R8G8B8A8_UNORM realtime hevc_nvenc capture
    const std::string mp4Rgba = (std::filesystem::path(outDir) / "d3d12_rgba_red_hevc.mp4").string();
    {
        json::Value args = json::Value::makeObject();
        args["outputPath"]     = json::Value::makeString(mp4Rgba);
        args["fps"]            = json::Value::makeInt(30);
        args["codec"]          = json::Value::makeString("hevc_nvenc");
        args["crf"]            = json::Value::makeInt(16);
        args["captureBackend"] = json::Value::makeString("d3d12");

        json::Value r;
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok") ||
            r.getString("backend") != "d3d12" || r.getString("pixelFormat") != "rgba") {
            std::cerr << "[FAIL] D3D12 RGBA start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        const ULONGLONG t0 = GetTickCount64();
        while (GetTickCount64() - t0 < 1000) {
            app.renderFrame(pureRed);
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
            app.renderFrame(pureRed);
            Sleep(10);
        }
        stopper.join();

        const int64_t written = stopRes.getInt("framesWritten");
        if (!stopOk || !stopRes.getBool("ok") || written < 27 || written > 34 ||
            stopRes.getInt("framesDropped") != 0 || stopRes.getInt("bytes") <= 0) {
            std::cerr << "[FAIL] D3D12 RGBA HEVC capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] D3D12 R8G8B8A8_UNORM HEVC captured: " << json::dump(stopRes) << "\n";
    }

    // Test 2: ResizeBuffers -> 640x360 B8G8R8A8_UNORM + Lockstep libx264 capture
    const std::string mp4Bgra = (std::filesystem::path(outDir) / "d3d12_bgra_red_lockstep.mp4").string();
    {
        if (!app.resize(640, 360, DXGI_FORMAT_B8G8R8A8_UNORM)) {
            return 1;
        }
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);

        json::Value r;
        if (!callPipe(pid, "cinema_status", "{}", r) || r.getInt("width") != 640 || r.getInt("height") != 360 ||
            r.getString("pixelFormat") != "bgra") {
            std::cerr << "[FAIL] Expected 640x360 bgra after D3D12 ResizeBuffers: " << json::dump(r) << "\n";
            return 1;
        }
        std::cout << "[PASS] D3D12 ResizeBuffers -> 640x360 B8G8R8A8_UNORM (bgra) verified\n";

        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4Bgra);
        args["fps"]        = json::Value::makeInt(30);
        args["codec"]      = json::Value::makeString("libx264");
        args["crf"]        = json::Value::makeInt(16);
        args["frameStep"]  = json::Value::makeBool(true);
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] D3D12 BGRA lockstep start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        LARGE_INTEGER freq{}, q0{}, q1{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&q0);
        constexpr int kSteps = 15;
        for (int i = 0; i < kSteps; ++i) {
            app.renderFrame(pureRed);
            Sleep(2);
        }
        QueryPerformanceCounter(&q1);

        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] D3D12 BGRA lockstep stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);

        const double virtAdv = static_cast<double>(q1.QuadPart - q0.QuadPart) / static_cast<double>(freq.QuadPart);
        if (stopRes.getInt("framesWritten") != kSteps || stopRes.getInt("framesDropped") != 0 ||
            stopRes.getInt("bytes") <= 0 || std::fabs(virtAdv - 0.5) > 0.025) {
            std::cerr << "[FAIL] D3D12 BGRA lockstep mismatch (virtAdv=" << virtAdv << "s): " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] D3D12 B8G8R8A8_UNORM lockstep captured (exact " << kSteps << " frames, virtAdv="
                  << virtAdv << "s): " << json::dump(stopRes) << "\n";
    }

    // Test 3: ResizeBuffers -> 320x180 R10G10B10A2_UNORM (10-bit PBR/HDR packing)
    const std::string mp4Hdr10 = (std::filesystem::path(outDir) / "d3d12_r10g10b10a2_red.mp4").string();
    {
        if (!app.resize(320, 180, DXGI_FORMAT_R10G10B10A2_UNORM)) {
            return 1;
        }
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);

        json::Value r;
        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4Hdr10);
        args["fps"]        = json::Value::makeInt(30);
        args["codec"]      = json::Value::makeString("libx264");
        args["crf"]        = json::Value::makeInt(16);
        args["frameStep"]  = json::Value::makeBool(true);
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok") ||
            r.getString("pixelFormat") != "rgba") {
            std::cerr << "[FAIL] D3D12 R10G10B10A2 start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }
        for (int i = 0; i < 10; ++i) {
            app.renderFrame(pureRed);
            Sleep(2);
        }
        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok") ||
            stopRes.getInt("framesWritten") != 10 || stopRes.getInt("framesDropped") != 0) {
            std::cerr << "[FAIL] D3D12 R10G10B10A2 stop failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);
        std::cout << "[PASS] D3D12 R10G10B10A2_UNORM 10-bit packing captured (10/10 frames): " << json::dump(stopRes) << "\n";
    }

    // Test 4: Low-FPS (~6 FPS heavy PBR shader: 130-165ms/frame) -> 120 FPS Lockstep Stress Test
    // + Exact maxFrames=120 Auto-Stop (intentionally renders 20 extra swaps after maxFrames!)
    const std::string mp4Stress120 = (std::filesystem::path(outDir) / "d3d12_heavy_120fps_exact120.mp4").string();
    {
        if (!app.resize(320, 180, DXGI_FORMAT_R8G8B8A8_UNORM)) {
            return 1;
        }
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);

        json::Value r;
        if (!callPipe(pid, "cinema_framestep_mode", "{\"enabled\":true,\"fps\":120,\"watchdogMs\":1500}", r) ||
            !r.getBool("ok") || std::fabs(r.getDouble("watchdogMs", 0.0) - 1500.0) > 1.0) {
            std::cerr << "[FAIL] cinema_framestep_mode(120, watchdogMs=1500) failed: " << json::dump(r) << "\n";
            return 1;
        }

        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4Stress120);
        args["fps"]        = json::Value::makeInt(120);
        args["codec"]      = json::Value::makeString("libx264");
        args["crf"]        = json::Value::makeInt(16);
        args["frameStep"]  = json::Value::makeBool(true);
        args["maxFrames"]  = json::Value::makeInt(120);
        args["watchdogMs"] = json::Value::makeNumber(1500.0);

        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok") ||
            r.getInt("maxFrames") != 120 || std::fabs(r.getDouble("watchdogMs", 0.0) - 1500.0) > 1.0) {
            std::cerr << "[FAIL] Heavy 120fps start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        LARGE_INTEGER freq{}, q0{}, q120{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&q0);

        // First 30 frames simulate 130-165ms heavy D3D12+ PBR render (~6.5 FPS real, well over old 108.33ms cap!);
        // Remaining 90 frames render fast to reach exact 120 frames, followed by 20 extra swaps after maxFrames!
        constexpr int kMaxFrames  = 120;
        constexpr int kExtraSwaps = 20;
        for (int i = 0; i < kMaxFrames + kExtraSwaps; ++i) {
            if (i < 30) {
                Sleep(130 + (i % 4) * 12); // 130..166ms per frame (~6.5 FPS!)
            } else {
                Sleep(2);
            }
            app.renderFrame(pureRed);
            if (i == kMaxFrames - 1) {
                QueryPerformanceCounter(&q120);
            }
        }

        const double virtAdv120 = static_cast<double>(q120.QuadPart - q0.QuadPart) / static_cast<double>(freq.QuadPart);

        json::Value stCap;
        if (!callPipe(pid, "cinema_status", "{}", stCap) || !stCap.getBool("ok") ||
            stCap.getInt("maxFrames") != kMaxFrames || !stCap.getBool("maxFramesReached") ||
            stCap.getInt("watchdogTriggers") != 0 || stCap.getInt("framesCaptured") != kMaxFrames) {
            std::cerr << "[FAIL] Heavy 120fps status assertion failed: " << json::dump(stCap) << "\n";
            return 1;
        }

        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] Heavy 120fps stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);

        if (stopRes.getInt("framesCaptured") != kMaxFrames || stopRes.getInt("framesWritten") != kMaxFrames ||
            stopRes.getInt("framesDropped") != 0 || stopRes.getInt("watchdogTriggers") != 0 ||
            !stopRes.getBool("maxFramesReached") || std::fabs(virtAdv120 - 1.0) > 0.025) {
            std::cerr << "[FAIL] Heavy 120fps stress mismatch (virtAdv120=" << virtAdv120 << "s): "
                      << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] Heavy-Shader ~6 FPS -> 120 FPS Lockstep + exact maxFrames=120 (+20 extra swaps ignored, "
                  << "virtAdv120=" << virtAdv120 << "s, watchdogTriggers=0): " << json::dump(stopRes) << "\n";
        if (!test::checkVideo(mp4Stress120, 120, 120, 320, 180, "Pipe D3D12 heavy 120fps") ||
            !test::checkPixel(mp4Stress120, 0, 160, 90, 235, 15, 15, 6, "Pipe D3D12 RGBA color fidelity")) {
            return 1;
        }
    }

    double pipeBenchMs = 0.0;

    // Test 5 (Benchmark): High-Throughput D3D12 2560x1369 -> 1920x1080 @ 120 FPS Lockstep
    // with syncInterval=1 (verifies VSync bypass + 3-slot async readback worker + 32MB pipe + NVENC p4 + bicubic scale!)
    const std::string mp4Bench = (std::filesystem::path(outDir) / "d3d12_bench_2560x1369_to_1080p120.mp4").string();
    {
        if (!app.resize(2560, 1369, DXGI_FORMAT_R8G8B8A8_UNORM)) {
            return 1;
        }
        app.renderFrame(pureRed, 0, false);
        app.renderFrame(pureRed, 0, false);

        json::Value r;
        if (!callPipe(pid, "cinema_framestep_mode", "{\"enabled\":true,\"fps\":120,\"watchdogMs\":1500}", r) ||
            !r.getBool("ok")) {
            std::cerr << "[FAIL] Bench framestep_mode failed: " << json::dump(r) << "\n";
            return 1;
        }

        constexpr int kBenchFrames = 120;
        json::Value args = json::Value::makeObject();
        args["outputPath"]   = json::Value::makeString(mp4Bench);
        args["fps"]          = json::Value::makeInt(120);
        args["codec"]        = json::Value::makeString("hevc_nvenc");
        args["crf"]          = json::Value::makeInt(16);
        args["outputWidth"]  = json::Value::makeInt(1920);
        args["outputHeight"] = json::Value::makeInt(1080);
        args["frameStep"]    = json::Value::makeBool(true);
        args["maxFrames"]    = json::Value::makeInt(kBenchFrames);
        args["watchdogMs"]   = json::Value::makeNumber(1500.0);

        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] Bench start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        // Read wall-clock time via cinema_status.elapsedSec (uses unhooked VirtualClock::realTimeSec()).
        for (int i = 0; i < kBenchFrames; ++i) {
            const float c[4] = {0.1f + 0.8f * (static_cast<float>(i % 60) / 60.0f), 0.25f, 0.7f, 1.0f};
            // Pass syncInterval=1 intentionally to verify lockstep VSync override (syncInterval=0)!
            app.renderFrame(c, 1, true);
        }
        app.waitGpu();

        json::Value stBench;
        if (!callPipe(pid, "cinema_status", "{}", stBench) || !stBench.getBool("ok")) {
            std::cerr << "[FAIL] Bench status failed: " << json::dump(stBench) << "\n";
            return 1;
        }
        const double realElapsedSec = stBench.getDouble("elapsedSec", 0.0);
        const double msPerFrame     = (realElapsedSec * 1000.0) / static_cast<double>(kBenchFrames);
        const double effectiveFps   = (realElapsedSec > 0.0) ? (static_cast<double>(kBenchFrames) / realElapsedSec) : 0.0;

        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] Bench stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);

        if (stopRes.getInt("framesCaptured") != kBenchFrames || stopRes.getInt("framesWritten") != kBenchFrames ||
            stopRes.getInt("framesDropped") != 0 || stopRes.getInt("watchdogTriggers") != 0 ||
            !stopRes.getBool("maxFramesReached") || stopRes.getInt("bytes") <= 0) {
            std::cerr << "[FAIL] Bench D3D12 2560x1369->1080p120 mismatch: " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] D3D12 2560x1369->1080p120 Lockstep Benchmark (syncInterval=1->0, P0+P1+P2): "
                  << kBenchFrames << "/" << kBenchFrames << " frames, 0 dropped, realElapsed="
                  << realElapsedSec << "s (" << msPerFrame << " ms/frame, " << effectiveFps
                  << " fps): " << json::dump(stopRes) << "\n";
        pipeBenchMs = msPerFrame;
        if (!test::checkVideo(mp4Bench, kBenchFrames, 120, 1920, 1080, "Pipe D3D12 bench 1080p120")) {
            return 1;
        }
    }

    // In-process VRAM zero-copy NVENC (capturePipeline = "nvenc_zerocopy")
    auto runLockstep = [&](const std::string& mp4, int fps, int frames, const char* codec, const char* pipeline,
                           int outW, int outH, const float* color, UINT syncInterval, json::Value& startRes,
                           json::Value& stopRes, double& realSec) -> bool {
        json::Value r;
        const std::string fsArgs = "{\"enabled\":true,\"fps\":" + std::to_string(fps) + ",\"watchdogMs\":1500}";
        if (!callPipe(pid, "cinema_framestep_mode", fsArgs, r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] framestep_mode failed: " << json::dump(r) << "\n";
            return false;
        }
        json::Value args = json::Value::makeObject();
        args["outputPath"]      = json::Value::makeString(mp4);
        args["fps"]             = json::Value::makeInt(fps);
        args["codec"]           = json::Value::makeString(codec);
        args["crf"]             = json::Value::makeInt(16);
        args["frameStep"]       = json::Value::makeBool(true);
        args["maxFrames"]       = json::Value::makeInt(frames);
        args["watchdogMs"]      = json::Value::makeNumber(1500.0);
        args["capturePipeline"] = json::Value::makeString(pipeline);
        if (outW > 0) args["outputWidth"] = json::Value::makeInt(outW);
        if (outH > 0) args["outputHeight"] = json::Value::makeInt(outH);
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), startRes) || !startRes.getBool("ok")) {
            std::cerr << "[FAIL] start_capture failed: " << json::dump(startRes) << "\n";
            return false;
        }
        for (int i = 0; i < frames + 3; ++i) {
            if (color) {
                app.renderFrame(color, syncInterval, true);
            } else {
                const float c[4] = {0.1f + 0.8f * (static_cast<float>(i % 60) / 60.0f), 0.25f, 0.7f, 1.0f};
                app.renderFrame(c, syncInterval, true);
            }
        }
        app.waitGpu();
        json::Value st;
        callPipe(pid, "cinema_status", "{}", st);
        realSec = st.getDouble("elapsedSec", 0.0);
        const bool stopOk = callPipe(pid, "cinema_stop_capture", "{}", stopRes);
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);
        if (!stopOk || !stopRes.getBool("ok") || stopRes.getInt("framesWritten") != frames ||
            stopRes.getInt("framesCaptured") != frames || stopRes.getInt("framesDropped") != 0 ||
            !stopRes.getBool("maxFramesReached") || stopRes.getInt("bytes") <= 0) {
            std::cerr << "[FAIL] lockstep capture mismatch (" << mp4 << "): " << json::dump(stopRes) << "\n";
            return false;
        }
        return true;
    };

    // Test 6: Zero-copy RGBA 320x180 HEVC lockstep (exact 30 frames) + BT.709 + RGB color fidelity
    {
        if (!app.resize(320, 180, DXGI_FORMAT_R8G8B8A8_UNORM)) return 1;
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);
        json::Value stZc;
        callPipe(pid, "cinema_status", "{}", stZc);
        if (!stZc.getBool("zeroCopyAvailable")) {
            std::cerr << "[FAIL] zeroCopyAvailable=false on NVIDIA machine: " << json::dump(stZc) << "\n";
            return 1;
        }
        const std::string mp4 = (std::filesystem::path(outDir) / "zc_d3d12_rgba_hevc_30f.mp4").string();
        json::Value s, e;
        double sec = 0.0;
        if (!runLockstep(mp4, 30, 30, "hevc_nvenc", "nvenc_zerocopy", 0, 0, pureRed, 0, s, e, sec)) return 1;
        if (s.getString("activePipeline") != "nvenc_zerocopy" || e.getString("activePipeline") != "nvenc_zerocopy") {
            std::cerr << "[FAIL] Expected activePipeline=nvenc_zerocopy: start=" << json::dump(s) << " stop=" << json::dump(e)
                      << "\n";
            return 1;
        }
        std::cout << "[PASS] Zero-copy D3D12 RGBA HEVC lockstep 30/30: " << json::dump(e) << "\n";
        if (!test::checkVideo(mp4, 30, 30, 320, 180, "ZC D3D12 RGBA") ||
            !test::checkPixel(mp4, 0, 160, 90, 235, 15, 15, 6, "ZC D3D12 RGBA color (frame 0)") ||
            !test::checkPixel(mp4, 29, 160, 90, 235, 15, 15, 6, "ZC D3D12 RGBA color (last frame)")) {
            return 1;
        }
    }

    // Test 6b: Zero-copy realtime paced capture (30fps, ~1s, duplicate-frame pacing path)
    {
        const std::string mp4 = (std::filesystem::path(outDir) / "zc_d3d12_realtime_30fps.mp4").string();
        json::Value args = json::Value::makeObject();
        args["outputPath"]      = json::Value::makeString(mp4);
        args["fps"]             = json::Value::makeInt(30);
        args["codec"]           = json::Value::makeString("hevc_nvenc");
        args["capturePipeline"] = json::Value::makeString("nvenc_zerocopy");
        json::Value r;
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok") ||
            r.getString("activePipeline") != "nvenc_zerocopy") {
            std::cerr << "[FAIL] ZC realtime start failed: " << json::dump(r) << "\n";
            return 1;
        }
        const ULONGLONG t0 = GetTickCount64();
        while (GetTickCount64() - t0 < 1000) {
            app.renderFrame(pureRed);
            Sleep(10);
        }
        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok") ||
            stopRes.getInt("framesWritten") < 27 || stopRes.getInt("framesWritten") > 34 ||
            stopRes.getInt("framesDropped") != 0) {
            std::cerr << "[FAIL] ZC realtime capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] Zero-copy D3D12 realtime 30fps paced: " << json::dump(stopRes) << "\n";
    }

    // Test 7: Zero-copy BGRA 640x360 H.264 lockstep (exact 15 frames) after ResizeBuffers
    {
        if (!app.resize(640, 360, DXGI_FORMAT_B8G8R8A8_UNORM)) return 1;
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);
        const std::string mp4 = (std::filesystem::path(outDir) / "zc_d3d12_bgra_h264_15f.mp4").string();
        json::Value s, e;
        double sec = 0.0;
        if (!runLockstep(mp4, 30, 15, "h264_nvenc", "nvenc_zerocopy", 0, 0, pureRed, 0, s, e, sec)) return 1;
        if (e.getString("activePipeline") != "nvenc_zerocopy") {
            std::cerr << "[FAIL] ZC BGRA not zero-copy: " << json::dump(e) << "\n";
            return 1;
        }
        std::cout << "[PASS] Zero-copy D3D12 BGRA H.264 lockstep 15/15: " << json::dump(e) << "\n";
        if (!test::checkVideo(mp4, 15, 30, 640, 360, "ZC D3D12 BGRA H.264") ||
            !test::checkPixel(mp4, 7, 320, 180, 235, 15, 15, 6, "ZC D3D12 BGRA color (no R/B swap)")) {
            return 1;
        }
    }

    // Test 8: Zero-copy R10G10B10A2_UNORM 320x180 (10-bit PBR swapchain) lockstep (exact 10 frames)
    {
        if (!app.resize(320, 180, DXGI_FORMAT_R10G10B10A2_UNORM)) return 1;
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);
        const std::string mp4 = (std::filesystem::path(outDir) / "zc_d3d12_r10g10b10a2_10f.mp4").string();
        json::Value s, e;
        double sec = 0.0;
        if (!runLockstep(mp4, 30, 10, "hevc_nvenc", "nvenc_zerocopy", 0, 0, pureRed, 0, s, e, sec)) return 1;
        if (e.getString("activePipeline") != "nvenc_zerocopy") {
            std::cerr << "[FAIL] ZC R10G10B10A2 not zero-copy: " << json::dump(e) << "\n";
            return 1;
        }
        std::cout << "[PASS] Zero-copy D3D12 R10G10B10A2 lockstep 10/10: " << json::dump(e) << "\n";
        if (!test::checkVideo(mp4, 10, 30, 320, 180, "ZC D3D12 R10G10B10A2") ||
            !test::checkPixel(mp4, 5, 160, 90, 235, 15, 15, 6, "ZC D3D12 10-bit color")) {
            return 1;
        }
    }

    // Test 9: Zero-copy benchmark 2560x1369 -> 1920x1080 @ 120 FPS lockstep (same workload as pipe Test 5)
    {
        if (!app.resize(2560, 1369, DXGI_FORMAT_R8G8B8A8_UNORM)) return 1;
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);
        const std::string mp4 = (std::filesystem::path(outDir) / "zc_d3d12_bench_2560x1369_to_1080p120.mp4").string();
        json::Value s, e;
        double sec = 0.0;
        if (!runLockstep(mp4, 120, 120, "hevc_nvenc", "nvenc_zerocopy", 1920, 1080, nullptr, 1, s, e, sec)) return 1;
        if (e.getString("activePipeline") != "nvenc_zerocopy") {
            std::cerr << "[FAIL] ZC bench not zero-copy: " << json::dump(e) << "\n";
            return 1;
        }
        const double zcMs = sec * 1000.0 / 120.0;
        std::cout << "[PASS] Zero-copy D3D12 2560x1369->1080p120 Benchmark: 120/120 frames, realElapsed=" << sec << "s ("
                  << zcMs << " ms/frame, " << (sec > 0.0 ? 120.0 / sec : 0.0) << " fps) vs pipe " << pipeBenchMs
                  << " ms/frame (speedup x" << (zcMs > 0.0 ? pipeBenchMs / zcMs : 0.0) << "): " << json::dump(e) << "\n";
        if (!test::checkVideo(mp4, 120, 120, 1920, 1080, "ZC D3D12 bench 1080p120")) return 1;
    }

    // Test 10: libx264 + capturePipeline=nvenc_zerocopy -> transparent fallback to pipe with fallbackReason
    {
        if (!app.resize(320, 180, DXGI_FORMAT_R8G8B8A8_UNORM)) return 1;
        app.renderFrame(pureRed);
        app.renderFrame(pureRed);
        const std::string mp4 = (std::filesystem::path(outDir) / "zc_fallback_libx264_10f.mp4").string();
        json::Value s, e;
        double sec = 0.0;
        if (!runLockstep(mp4, 30, 10, "libx264", "nvenc_zerocopy", 0, 0, pureRed, 0, s, e, sec)) return 1;
        if (s.getString("activePipeline") != "pipe" || s.getString("fallbackReason").empty() ||
            e.getString("activePipeline") != "pipe") {
            std::cerr << "[FAIL] Expected libx264 fallback to pipe: start=" << json::dump(s) << " stop=" << json::dump(e)
                      << "\n";
            return 1;
        }
        std::cout << "[PASS] libx264 + nvenc_zerocopy -> pipe fallback (reason: " << s.getString("fallbackReason")
                  << "): " << json::dump(e) << "\n";
        if (!test::checkVideo(mp4, 10, 30, 320, 180, "Fallback libx264 pipe")) return 1;
    }

    shutdown();
    app.destroy();
    DestroyWindow(hwnd);
    UnregisterClassW(wc.lpszClassName, wc.hInstance);
    FreeLibrary(hHook);
    std::cout << "[PASS] All RenderDragon D3D12 smoke tests succeeded!\n";
    return 0;
}
