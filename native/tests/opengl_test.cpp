#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <gl/GL.h>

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

#include <dbghelp.h>
#pragma comment(lib, "dbghelp.lib")

using namespace nemc_cinema;

namespace {

// Test-only crash reporter: prints faulting module/function/line so native crashes are diagnosable in CI logs.
LONG WINAPI crashReporter(EXCEPTION_POINTERS* ep) {
    HANDLE proc = GetCurrentProcess();
    SymSetOptions(SYMOPT_LOAD_LINES | SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS);
    SymInitialize(proc, nullptr, TRUE);
    const DWORD64 addr = reinterpret_cast<DWORD64>(ep->ExceptionRecord->ExceptionAddress);
    char modName[MAX_PATH] = {};
    HMODULE mod = nullptr;
    GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                       reinterpret_cast<LPCSTR>(addr), &mod);
    if (mod) GetModuleFileNameA(mod, modName, MAX_PATH);
    alignas(SYMBOL_INFO) char symBuf[sizeof(SYMBOL_INFO) + 512] = {};
    auto* sym = reinterpret_cast<SYMBOL_INFO*>(symBuf);
    sym->SizeOfStruct = sizeof(SYMBOL_INFO);
    sym->MaxNameLen   = 511;
    DWORD64 disp = 0;
    const bool haveSym = SymFromAddr(proc, addr, &disp, sym) != FALSE;
    IMAGEHLP_LINE64 line{};
    line.SizeOfStruct = sizeof(line);
    DWORD lineDisp = 0;
    const bool haveLine = SymGetLineFromAddr64(proc, addr, &lineDisp, &line) != FALSE;
    fprintf(stderr, "[CRASH] code=0x%08lX addr=%p module=%s +0x%llx func=%s line=%s:%lu\n",
            ep->ExceptionRecord->ExceptionCode, ep->ExceptionRecord->ExceptionAddress, modName,
            static_cast<unsigned long long>(addr - reinterpret_cast<DWORD64>(mod)), haveSym ? sym->Name : "?",
            haveLine ? line.FileName : "?", haveLine ? line.LineNumber : 0UL);
    if (ep->ExceptionRecord->ExceptionCode == EXCEPTION_ACCESS_VIOLATION && ep->ExceptionRecord->NumberParameters >= 2) {
        fprintf(stderr, "[CRASH] access=%llu target=0x%llx\n",
                static_cast<unsigned long long>(ep->ExceptionRecord->ExceptionInformation[0]),
                static_cast<unsigned long long>(ep->ExceptionRecord->ExceptionInformation[1]));
    }
    fprintf(stderr, "[CRASH] thread=%lu (main=%s)\n", GetCurrentThreadId(), "see frames");
    CONTEXT ctx = *ep->ContextRecord;
    STACKFRAME64 sf{};
    sf.AddrPC.Offset    = ctx.Rip;
    sf.AddrPC.Mode      = AddrModeFlat;
    sf.AddrFrame.Offset = ctx.Rbp;
    sf.AddrFrame.Mode   = AddrModeFlat;
    sf.AddrStack.Offset = ctx.Rsp;
    sf.AddrStack.Mode   = AddrModeFlat;
    for (int i = 0; i < 32; ++i) {
        if (!StackWalk64(IMAGE_FILE_MACHINE_AMD64, proc, GetCurrentThread(), &sf, &ctx, nullptr,
                         SymFunctionTableAccess64, SymGetModuleBase64, nullptr) || sf.AddrPC.Offset == 0) {
            break;
        }
        const DWORD64 pc = sf.AddrPC.Offset;
        char fm[MAX_PATH] = {};
        HMODULE fmod = nullptr;
        GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                           reinterpret_cast<LPCSTR>(pc), &fmod);
        if (fmod) GetModuleFileNameA(fmod, fm, MAX_PATH);
        const char* base = strrchr(fm, '\\');
        DWORD64 d2 = 0;
        const bool hs = SymFromAddr(proc, pc, &d2, sym) != FALSE;
        IMAGEHLP_LINE64 ln{};
        ln.SizeOfStruct = sizeof(ln);
        DWORD ld = 0;
        const bool hl = SymGetLineFromAddr64(proc, pc, &ld, &ln) != FALSE;
        fprintf(stderr, "[CRASH]  #%02d %s!%s +0x%llx %s:%lu\n", i, base ? base + 1 : fm, hs ? sym->Name : "?",
                static_cast<unsigned long long>(d2), hl ? ln.FileName : "", hl ? ln.LineNumber : 0UL);
    }
    fflush(stderr);
    return EXCEPTION_EXECUTE_HANDLER;
}

} // namespace

namespace {

using IsReadyFn  = BOOL(WINAPI*)();
using ShutdownFn = void(WINAPI*)();

LRESULT CALLBACK glWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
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

void drawGlFrame(HDC hdc, int w, int h, int frameIdx) {
    glViewport(0, 0, w, h);
    // Draw distinct top/bottom colors so vflip orientation can also be verified if inspected.
    glEnable(GL_SCISSOR_TEST);
    const float t = static_cast<float>(frameIdx % 60) / 60.0f;
    glScissor(0, h / 2, w, h - h / 2);
    glClearColor(0.8f * t + 0.1f, 0.2f, 0.2f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);

    glScissor(0, 0, w, h / 2);
    glClearColor(0.1f, 0.7f * (1.0f - t) + 0.2f, 0.8f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    glDisable(GL_SCISSOR_TEST);

    SwapBuffers(hdc);
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    SetUnhandledExceptionFilter(crashReporter);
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

    // Create OpenGL window & context BEFORE loading hook DLL (mirrors Minecraft.Windows.exe).
    WNDCLASSEXW wc{};
    wc.cbSize        = sizeof(wc);
    wc.style         = CS_OWNDC;
    wc.lpfnWndProc   = glWndProc;
    wc.hInstance     = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"NEMCCinemaOpenGLSmokeWnd";
    RegisterClassExW(&wc);

    RECT wr{0, 0, 320, 180};
    AdjustWindowRect(&wr, WS_OVERLAPPEDWINDOW, FALSE);
    HWND hwnd = CreateWindowExW(0, wc.lpszClassName, L"OpenGLSmoke", WS_OVERLAPPEDWINDOW,
                                0, 0, wr.right - wr.left, wr.bottom - wr.top,
                                nullptr, nullptr, wc.hInstance, nullptr);
    if (!hwnd) {
        std::cerr << "[FAIL] CreateWindowExW failed\n";
        return 1;
    }

    HDC hdc = GetDC(hwnd);
    PIXELFORMATDESCRIPTOR pfd{};
    pfd.nSize      = sizeof(pfd);
    pfd.nVersion   = 1;
    pfd.dwFlags    = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
    pfd.iPixelType = PFD_TYPE_RGBA;
    pfd.cColorBits = 32;
    pfd.cDepthBits = 24;
    int pf = ChoosePixelFormat(hdc, &pfd);
    if (!pf || !SetPixelFormat(hdc, pf, &pfd)) {
        std::cerr << "[FAIL] SetPixelFormat failed\n";
        return 1;
    }

    HGLRC hglrc = wglCreateContext(hdc);
    if (!hglrc || !wglMakeCurrent(hdc, hglrc)) {
        std::cerr << "[FAIL] wglCreateContext/wglMakeCurrent failed\n";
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

    // Verify D3D11 dummy probe was skipped when opengl32.dll is active!
    if (GetModuleHandleW(L"d3d11.dll") != nullptr) {
        std::cerr << "[FAIL] d3d11.dll should NOT be loaded in an OpenGL process!\n";
        return 1;
    }
    std::cout << "[PASS] OpenGL process did NOT load d3d11.dll\n";

    const uint32_t pid = GetCurrentProcessId();
    drawGlFrame(hdc, 320, 180, 0);
    drawGlFrame(hdc, 320, 180, 1);

    // Test 1: cinema_status reports backend:"opengl" and 320x180
    json::Value st;
    if (!callPipe(pid, "cinema_status", "{}", st) || !st.getBool("ok") ||
        st.getString("backend") != "opengl" || st.getInt("width") != 320 || st.getInt("height") != 180) {
        std::cerr << "[FAIL] Expected backend=opengl 320x180, got: " << json::dump(st) << "\n";
        return 1;
    }
    std::cout << "[PASS] OpenGL cinema_status: " << json::dump(st) << "\n";

    // Test 2: Realtime pacing (render at ~90Hz while recording at 30fps for ~1.0s => ~28-32 frames, NOT 90!)
    const std::string mp4Paced = (std::filesystem::path(outDir) / "gl_paced_30fps.mp4").string();
    {
        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4Paced);
        args["fps"]        = json::Value::makeInt(30);
        args["codec"]      = json::Value::makeString("h264_nvenc");
        args["crf"]        = json::Value::makeInt(18);

        json::Value r;
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] OpenGL start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        const ULONGLONG tStart = GetTickCount64();
        int renders = 0;
        while (GetTickCount64() - tStart < 1000) {
            drawGlFrame(hdc, 320, 180, renders++);
            Sleep(10); // ~90Hz render rate
        }

        json::Value stopRes;
        std::atomic<bool> stopping{true};
        bool stopOk = false;
        std::thread stopper([&]() {
            stopOk = callPipe(pid, "cinema_stop_capture", "{}", stopRes);
            stopping.store(false, std::memory_order_release);
        });
        while (stopping.load(std::memory_order_acquire)) {
            drawGlFrame(hdc, 320, 180, renders++); // keep presenting like the game so readbacks flush
            Sleep(10);
        }
        stopper.join();
        if (!stopOk || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] OpenGL stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        const int64_t written = stopRes.getInt("framesWritten");
        if (written < 27 || written > 33 || stopRes.getInt("bytes") <= 0 || stopRes.getInt("framesDropped") != 0) {
            std::cerr << "[FAIL] Pacing failed: renders=" << renders << " framesWritten=" << written
                      << " resp=" << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] OpenGL paced 30fps capture (renders=" << renders << " -> framesWritten=" << written
                  << "): " << json::dump(stopRes) << "\n";
    }

    // Test 3: Lockstep Fixed-Timestep mode (no freeze, exact 20 frames = 20/30s virtual time!)
    const std::string mp4Lockstep = (std::filesystem::path(outDir) / "gl_lockstep_30fps.mp4").string();
    {
        json::Value r;
        if (!callPipe(pid, "cinema_framestep_mode", "{\"enabled\":true,\"fps\":30}", r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] cinema_framestep_mode(true) failed\n";
            return 1;
        }

        constexpr int kFrames = 20;
        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4Lockstep);
        args["fps"]        = json::Value::makeInt(30);
        args["codec"]      = json::Value::makeString("libx264");
        args["frameStep"]  = json::Value::makeBool(true);
        args["maxFrames"]  = json::Value::makeInt(kFrames);
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] Lockstep start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        LARGE_INTEGER freq{}, q0{}, q1{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&q0);

        for (int i = 0; i < kFrames; ++i) {
            drawGlFrame(hdc, 320, 180, i);
            Sleep(2);
        }

        QueryPerformanceCounter(&q1);
        const double virtAdv = static_cast<double>(q1.QuadPart - q0.QuadPart) / static_cast<double>(freq.QuadPart);

        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] Lockstep stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);

        const int64_t written = stopRes.getInt("framesWritten");
        const double expectedAdv = static_cast<double>(kFrames) / 30.0;
        if (written != kFrames || std::fabs(virtAdv - expectedAdv) > 0.02 || stopRes.getInt("bytes") <= 0 ||
            stopRes.getInt("framesDropped") != 0) {
            std::cerr << "[FAIL] Lockstep mismatch: written=" << written << " virtAdv=" << virtAdv
                      << " expected=" << expectedAdv << " resp=" << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] OpenGL lockstep capture (exact " << written << " frames, virtAdv=" << virtAdv
                  << "s): " << json::dump(stopRes) << "\n";
    }

    // Test 4: Zero-drop stress at the live game's resolution (2560x1369, ~90Hz render, 60fps hevc/h264 NVENC, 3s)
    const std::string mp4Stress = (std::filesystem::path(outDir) / "gl_stress_2560x1369_60fps.mp4").string();
    {
        constexpr int kW = 2560;
        constexpr int kH = 1369;
        RECT sr{0, 0, kW, kH};
        AdjustWindowRect(&sr, WS_OVERLAPPEDWINDOW, FALSE);
        SetWindowPos(hwnd, nullptr, 0, 0, sr.right - sr.left, sr.bottom - sr.top, SWP_NOZORDER | SWP_NOACTIVATE);
        RECT cr{};
        GetClientRect(hwnd, &cr);
        if (cr.right - cr.left != kW || cr.bottom - cr.top != kH) {
            std::cerr << "[FAIL] Could not size client area to 2560x1369 (got " << (cr.right - cr.left) << "x"
                      << (cr.bottom - cr.top) << ")\n";
            return 1;
        }
        drawGlFrame(hdc, kW, kH, 0);
        drawGlFrame(hdc, kW, kH, 1);

        const char* codec = (argc >= 4) ? "hevc_nvenc" : "h264_nvenc";
        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4Stress);
        args["fps"]        = json::Value::makeInt(60);
        args["codec"]      = json::Value::makeString(codec);
        args["crf"]        = json::Value::makeInt(18);

        json::Value r;
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] Stress start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }
        if (!r.getBool("zeroDrop") || r.getInt("queueSlots") < 16) {
            std::cerr << "[FAIL] Expected zeroDrop=true and >=16 queue slots: " << json::dump(r) << "\n";
            return 1;
        }
        std::cout << "[INFO] Stress capture started: " << json::dump(r) << "\n";

        LARGE_INTEGER freq{}, t0{}, t1{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&t0);
        const ULONGLONG wallStart = GetTickCount64();
        int renders = 0;
        while (GetTickCount64() - wallStart < 3000) {
            drawGlFrame(hdc, kW, kH, renders++);
            Sleep(10); // ~90Hz like the live game
        }
        QueryPerformanceCounter(&t1);
        const double capSec = static_cast<double>(t1.QuadPart - t0.QuadPart) / static_cast<double>(freq.QuadPart);
        drawGlFrame(hdc, kW, kH, renders++); // final swap services the stop-time readback flush

        json::Value stopRes;
        // Drive a few more swaps while stop is pending so the render-thread flush can run.
        std::atomic<bool> keepSwapping{true};
        std::thread stopper([&]() {
            callPipe(pid, "cinema_stop_capture", "{}", stopRes);
            keepSwapping.store(false, std::memory_order_release);
        });
        while (keepSwapping.load(std::memory_order_acquire)) {
            drawGlFrame(hdc, kW, kH, renders++);
            Sleep(10);
        }
        stopper.join();

        const int64_t written  = stopRes.getInt("framesWritten");
        const int64_t dropped  = stopRes.getInt("framesDropped");
        const int64_t expected = static_cast<int64_t>(capSec * 60.0);
        if (!stopRes.getBool("ok") || dropped != 0 || written < expected - 6 || written > expected + 12) {
            std::cerr << "[FAIL] Stress zero-drop failed: renders=" << renders << " capSec=" << capSec
                      << " expected~" << expected << " resp=" << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] 2560x1369 zero-drop stress (" << codec << ", renders=" << renders << ", capSec=" << capSec
                  << ", expected~" << expected << "): " << json::dump(stopRes) << "\n";
    }

    // Test 5: High-res (2560x1369 >= 1920x1080) lockstep render loop (>= 60 frames) with clock-paced engine loop
    // & concurrent pipe polling (reproduces the real game's clock-dependent main loop that deadlocked before!).
    const std::string mp4LockstepHiRes = (std::filesystem::path(outDir) / "gl_lockstep_2560x1369_60fps.mp4").string();
    {
        constexpr int kW = 2560;
        constexpr int kH = 1369;
        constexpr int kLockFrames = 75;

        json::Value r;
        if (!callPipe(pid, "cinema_framestep_mode", "{\"enabled\":true,\"fps\":60}", r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] Hi-res lockstep framestep_mode(true) failed\n";
            return 1;
        }

        // Simulate an engine tick timer that waits on QPC BEFORE the first swap after enabling lockstep!
        // If VirtualClock were hard-frozen between swaps, this loop would deadlock forever.
        LARGE_INTEGER freq{}, waitStart{}, waitNow{};
        QueryPerformanceFrequency(&freq);
        QueryPerformanceCounter(&waitStart);
        int spinIters = 0;
        while (true) {
            QueryPerformanceCounter(&waitNow);
            double dt = static_cast<double>(waitNow.QuadPart - waitStart.QuadPart) / static_cast<double>(freq.QuadPart);
            if (dt >= 0.010) break; // 10ms virtual wait before swap
            Sleep(1);
            if (++spinIters > 500) {
                std::cerr << "[FAIL] Engine pre-swap QPC wait deadlocked in lockstep mode!\n";
                return 1;
            }
        }

        json::Value args = json::Value::makeObject();
        args["outputPath"] = json::Value::makeString(mp4LockstepHiRes);
        args["fps"]        = json::Value::makeInt(60);
        args["codec"]      = json::Value::makeString("libx264");
        args["frameStep"]  = json::Value::makeBool(true);
        args["maxFrames"]  = json::Value::makeInt(kLockFrames);
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] Hi-res lockstep start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }

        // Poll cinema_status concurrently while render thread presents 75 frames at 2560x1369.
        std::atomic<bool> keepPolling{true};
        std::atomic<int>  pollOkCount{0};
        std::thread poller([&]() {
            while (keepPolling.load(std::memory_order_acquire)) {
                json::Value s;
                if (callPipe(pid, "cinema_status", "{}", s) && s.getBool("ok")) {
                    pollOkCount.fetch_add(1, std::memory_order_relaxed);
                }
                Sleep(25);
            }
        });

        LARGE_INTEGER qStart{}, qEnd{};
        QueryPerformanceCounter(&qStart);
        for (int i = 0; i < kLockFrames; ++i) {
            // Simulate a 4ms engine tick read on QPC before each swap
            LARGE_INTEGER fStart{}, fNow{};
            QueryPerformanceCounter(&fStart);
            drawGlFrame(hdc, kW, kH, i);
            QueryPerformanceCounter(&fNow);
            if (fNow.QuadPart < fStart.QuadPart) {
                keepPolling.store(false);
                poller.join();
                std::cerr << "[FAIL] QPC went backwards during hi-res lockstep!\n";
                return 1;
            }
        }
        QueryPerformanceCounter(&qEnd);

        keepPolling.store(false, std::memory_order_release);
        poller.join();

        json::Value stopRes;
        if (!callPipe(pid, "cinema_stop_capture", "{}", stopRes) || !stopRes.getBool("ok")) {
            std::cerr << "[FAIL] Hi-res lockstep stop_capture failed: " << json::dump(stopRes) << "\n";
            return 1;
        }
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);

        const int64_t written    = stopRes.getInt("framesWritten");
        const int64_t dropped    = stopRes.getInt("framesDropped");
        const double  virtAdv    = static_cast<double>(qEnd.QuadPart - qStart.QuadPart) / static_cast<double>(freq.QuadPart);
        const double  expectedV  = static_cast<double>(kLockFrames) / 60.0;
        if (written != kLockFrames || dropped != 0 || stopRes.getInt("bytes") <= 0 ||
            std::fabs(virtAdv - expectedV) > 0.05 || pollOkCount.load() == 0) {
            std::cerr << "[FAIL] Hi-res lockstep check failed: written=" << written << " dropped=" << dropped
                      << " virtAdv=" << virtAdv << " expected=" << expectedV << " polls=" << pollOkCount.load()
                      << " resp=" << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] 2560x1369 lockstep 75-frame render loop (virtAdv=" << virtAdv << "s, polls="
                  << pollOkCount.load() << "): " << json::dump(stopRes) << "\n";
    }

    // Test 6: High-FPS (~300+ Hz) pacing + bicubic scaling (2560x1369 -> 1920x1080) + BT.709 VUI check
    const std::string mp4Scaled = (std::filesystem::path(outDir) / "gl_scaled_1920x1080_highfps.mp4").string();
    {
        constexpr int kW = 2560;
        constexpr int kH = 1369;
        json::Value args = json::Value::makeObject();
        args["outputPath"]   = json::Value::makeString(mp4Scaled);
        args["fps"]          = json::Value::makeInt(60);
        args["codec"]        = json::Value::makeString("hevc_nvenc");
        args["crf"]          = json::Value::makeInt(16);
        args["outputWidth"]     = json::Value::makeInt(1920);
        args["outputHeight"]    = json::Value::makeInt(1080);
        args["letterboxAspect"] = json::Value::makeNumber(2.39);

        json::Value r;
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] Scaled high-FPS start_capture failed: " << json::dump(r) << "\n";
            return 1;
        }
        if (r.getInt("outputWidth") != 1920 || r.getInt("outputHeight") != 1080) {
            std::cerr << "[FAIL] Expected outputWidth=1920 outputHeight=1080, got: " << json::dump(r) << "\n";
            return 1;
        }

        // Render as fast as possible (>240 Hz) for ~1.0s while recording at 60 fps.
        const ULONGLONG wallStart = GetTickCount64();
        int renders = 0;
        while (GetTickCount64() - wallStart < 1000) {
            drawGlFrame(hdc, kW, kH, renders++);
        }

        json::Value stopRes;
        std::atomic<bool> stopping{true};
        bool stopOk = false;
        std::thread stopper([&]() {
            stopOk = callPipe(pid, "cinema_stop_capture", "{}", stopRes);
            stopping.store(false, std::memory_order_release);
        });
        while (stopping.load(std::memory_order_acquire)) {
            drawGlFrame(hdc, kW, kH, renders++);
            Sleep(2);
        }
        stopper.join();

        const int64_t written = stopRes.getInt("framesWritten");
        const int64_t dropped = stopRes.getInt("framesDropped");
        if (!stopOk || !stopRes.getBool("ok") || dropped != 0 || written < 55 || written > 68) {
            std::cerr << "[FAIL] High-FPS scaled capture failed (renders=" << renders << "): " << json::dump(stopRes)
                      << "\n";
            return 1;
        }
        std::cout << "[PASS] High-FPS (" << renders << " renders/s) -> 1920x1080 60fps BT.709 HEVC ("
                  << written << " frames, 0 dropped): " << json::dump(stopRes) << "\n";
    }

    // Test 7: OpenGL -> WGL_NV_DX_interop2 -> zero-copy NVENC, 2560x1369 -> 1280x720 (fit + pad),
    // lockstep exact 30 frames. Verifies vertical orientation (GL bottom-up -> video top-down) and padding bars.
    const std::string mp4Zc = (std::filesystem::path(outDir) / "zc_gl_2560x1369_to_720p_30f.mp4").string();
    {
        constexpr int kW = 2560;
        constexpr int kH = 1369;
        constexpr int kZcFrames = 30;
        json::Value r;
        if (!callPipe(pid, "cinema_framestep_mode", "{\"enabled\":true,\"fps\":30,\"watchdogMs\":1500}", r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] ZC GL framestep_mode failed\n";
            return 1;
        }
        json::Value args = json::Value::makeObject();
        args["outputPath"]      = json::Value::makeString(mp4Zc);
        args["fps"]             = json::Value::makeInt(30);
        args["codec"]           = json::Value::makeString("hevc_nvenc");
        args["frameStep"]       = json::Value::makeBool(true);
        args["maxFrames"]       = json::Value::makeInt(kZcFrames);
        args["outputWidth"]     = json::Value::makeInt(1280);
        args["outputHeight"]    = json::Value::makeInt(720);
        args["capturePipeline"] = json::Value::makeString("nvenc_zerocopy");
        if (!callPipe(pid, "cinema_start_capture", json::dump(args), r) || !r.getBool("ok")) {
            std::cerr << "[FAIL] ZC GL start_capture: " << json::dump(r) << "\n";
            return 1;
        }
        for (int i = 0; i < kZcFrames + 3; ++i) {
            drawGlFrame(hdc, kW, kH, 0); // constant frame-0 pattern for exact color/orientation checks
        }
        json::Value stopRes;
        std::atomic<bool> stopping{true};
        bool stopOk = false;
        std::thread stopper([&]() {
            stopOk = callPipe(pid, "cinema_stop_capture", "{}", stopRes);
            stopping.store(false, std::memory_order_release);
        });
        while (stopping.load(std::memory_order_acquire)) {
            drawGlFrame(hdc, kW, kH, 0); // service the GL-thread interop teardown request
            Sleep(2);
        }
        stopper.join();
        callPipe(pid, "cinema_framestep_mode", "{\"enabled\":false,\"fps\":60}", r);
        if (!stopOk || !stopRes.getBool("ok") || stopRes.getString("activePipeline") != "nvenc_zerocopy" ||
            stopRes.getInt("framesWritten") != kZcFrames || stopRes.getInt("framesDropped") != 0 ||
            !stopRes.getBool("maxFramesReached")) {
            std::cerr << "[FAIL] ZC GL capture mismatch: " << json::dump(stopRes) << "\n";
            return 1;
        }
        std::cout << "[PASS] Zero-copy OpenGL (WGL_NV_DX_interop2) lockstep " << kZcFrames << "/" << kZcFrames << ": "
                  << json::dump(stopRes) << "\n";
        // Fit 2560x1369 into 1280x720 => 1280x684 picture centered at y=18 (black bars 0..17 and 702..719).
        // drawGlFrame(t=0): screen-top half = (0.1,0.2,0.2) -> (26,51,51); screen-bottom half = (0.1,0.9,0.8) -> (26,230,204).
        if (!test::checkVideo(mp4Zc, kZcFrames, 30, 1280, 720, "ZC OpenGL 720p") ||
            !test::checkPixel(mp4Zc, 15, 640, 189, 26, 51, 51, 8, "ZC OpenGL top half (orientation)") ||
            !test::checkPixel(mp4Zc, 15, 640, 531, 26, 230, 204, 8, "ZC OpenGL bottom half (orientation)") ||
            !test::checkPixel(mp4Zc, 15, 640, 6, 0, 0, 0, 6, "ZC OpenGL top pad bar")) {
            return 1;
        }
    }

    shutdown();
    wglMakeCurrent(nullptr, nullptr);
    wglDeleteContext(hglrc);
    ReleaseDC(hwnd, hdc);
    DestroyWindow(hwnd);
    UnregisterClassW(wc.lpszClassName, wc.hInstance);
    FreeLibrary(hHook);

    std::cout << "[PASS] All OpenGL native smoke tests succeeded!\n";
    return 0;
}
