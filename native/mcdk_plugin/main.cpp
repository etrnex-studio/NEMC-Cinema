#include <mcdk/plugin/plugin.hpp>

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <atomic>
#include <cstdint>
#include <filesystem>
#include <mutex>
#include <string>
#include <string_view>

#include "../common/json_mini.hpp"
#include "../common/protocol.hpp"
#include "injector.hpp"

namespace {

using namespace nemc_cinema;
using namespace nemc_cinema::mcdk_plugin;

std::string makeErrorResponse(const std::string& message) {
    json::Value out = json::Value::makeObject();
    out["ok"]    = json::Value::makeBool(false);
    out["error"] = json::Value::makeString(message);
    return json::dump(out);
}

std::string makeDetachedStatusResponse(uint32_t pid, const std::string& lastError) {
    json::Value out = json::Value::makeObject();
    out["ok"]             = json::Value::makeBool(true);
    out["pid"]            = json::Value::makeInt(static_cast<int64_t>(pid));
    out["attached"]       = json::Value::makeBool(false);
    out["hooksInstalled"] = json::Value::makeBool(false);
    out["backend"]          = json::Value::makeString("unknown");
    out["preferredBackend"] = json::Value::makeString("auto");
    out["openglAvailable"]  = json::Value::makeBool(false);
    out["d3d11Available"]   = json::Value::makeBool(false);
    out["d3d12Available"]   = json::Value::makeBool(false);
    out["pixelFormat"]      = json::Value::makeString("unknown");
    out["width"]            = json::Value::makeInt(0);
    out["height"]         = json::Value::makeInt(0);
    out["outputWidth"]    = json::Value::makeInt(0);
    out["outputHeight"]   = json::Value::makeInt(0);
    out["resolution"]     = json::Value::makeString("0x0");
    out["recording"]      = json::Value::makeBool(false);
    out["framesCaptured"] = json::Value::makeInt(0);
    out["framesWritten"]  = json::Value::makeInt(0);
    out["framesDropped"]  = json::Value::makeInt(0);
    out["elapsedSec"]     = json::Value::makeNumber(0.0);
    out["timeScale"]      = json::Value::makeNumber(1.0);
    out["frameStepMode"]  = json::Value::makeBool(false);
    out["stepFps"]          = json::Value::makeNumber(static_cast<double>(proto::kDefaultFps));
    out["steppedFrames"]    = json::Value::makeInt(0);
    out["watchdogMs"]       = json::Value::makeNumber(500.0);
    out["watchdogTriggers"] = json::Value::makeInt(0);
    out["maxFrames"]        = json::Value::makeInt(0);
    out["maxFramesReached"] = json::Value::makeBool(false);
    out["codec"]          = json::Value::makeString("");
    out["outputPath"]     = json::Value::makeString("");
    out["lastError"]      = json::Value::makeString(lastError);
    out["zeroDrop"]          = json::Value::makeBool(true);
    out["queueSlots"]        = json::Value::makeInt(0);
    out["letterboxAspect"]   = json::Value::makeNumber(0.0);
    out["activePipeline"]    = json::Value::makeString("pipe");
    out["zeroCopyAvailable"] = json::Value::makeBool(false);
    out["fallbackReason"]    = json::Value::makeString("");
    out["fastStop"]          = json::Value::makeBool(true);
    out["avgFrameGapMs"]     = json::Value::makeNumber(0.0);
    out["avgPresentMs"]      = json::Value::makeNumber(0.0);
    out["avgReadbackWaitMs"] = json::Value::makeNumber(0.0);
    out["avgEncodeWaitMs"]   = json::Value::makeNumber(0.0);
    out["pipeName"]          = json::Value::makeString(pid ? proto::makePipeNameA(pid) : "");
    return json::dump(out);
}

bool sendPipeRequest(
    uint32_t pid,
    std::string_view method,
    std::string_view argsJson,
    std::string& outResponse,
    std::string& outError,
    DWORD connectTimeoutMs = 2500,
    DWORD ioTimeoutMs = 15000
) {
    const std::wstring pipeName = proto::makePipeNameW(pid);

    HANDLE pipe = INVALID_HANDLE_VALUE;
    const ULONGLONG deadline = GetTickCount64() + connectTimeoutMs;
    while (true) {
        pipe = CreateFileW(
            pipeName.c_str(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            nullptr
        );
        if (pipe != INVALID_HANDLE_VALUE) {
            break;
        }
        const DWORD err = GetLastError();
        const ULONGLONG now = GetTickCount64();
        if (now >= deadline) {
            outError = "Failed to connect to hook pipe (err=" + std::to_string(err) + ")";
            return false;
        }
        if (err == ERROR_PIPE_BUSY) {
            WaitNamedPipeW(pipeName.c_str(), static_cast<DWORD>(std::min<ULONGLONG>(200, deadline - now)));
        } else {
            Sleep(50);
        }
    }

    // Build compact single-line NDJSON RPC envelope (pretty-printed argsJson must never split lines).
    std::string cleanArgs(argsJson);
    if (cleanArgs.empty() || cleanArgs == "null") {
        cleanArgs = "{}";
    } else {
        json::Value parsedArgs;
        if (json::parse(cleanArgs, parsedArgs)) {
            cleanArgs = json::dump(parsedArgs);
        } else {
            cleanArgs.erase(
                std::remove_if(cleanArgs.begin(), cleanArgs.end(), [](char c) { return c == '\r' || c == '\n'; }),
                cleanArgs.end()
            );
            if (cleanArgs.empty()) cleanArgs = "{}";
        }
    }
    std::string payload = "{\"method\":" + json::escapeString(method) + ",\"params\":" + cleanArgs + "}\n";

    HANDLE ioEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!ioEvent) {
        CloseHandle(pipe);
        outError = "CreateEventW failed";
        return false;
    }

    auto writeAll = [&]() -> bool {
        size_t offset = 0;
        while (offset < payload.size()) {
            ResetEvent(ioEvent);
            OVERLAPPED ov{};
            ov.hEvent = ioEvent;
            DWORD written = 0;
            DWORD chunk = static_cast<DWORD>(std::min<size_t>(payload.size() - offset, 65536));
            BOOL ok = WriteFile(pipe, payload.data() + offset, chunk, &written, &ov);
            if (!ok) {
                if (GetLastError() != ERROR_IO_PENDING) return false;
                if (WaitForSingleObject(ioEvent, ioTimeoutMs) != WAIT_OBJECT_0) {
                    CancelIoEx(pipe, &ov);
                    DWORD cancelDummy = 0;
                    GetOverlappedResult(pipe, &ov, &cancelDummy, TRUE);
                    return false;
                }
                if (!GetOverlappedResult(pipe, &ov, &written, FALSE)) return false;
            }
            offset += written;
        }
        return true;
    };

    if (!writeAll()) {
        CloseHandle(ioEvent);
        CloseHandle(pipe);
        outError = "Failed to write request to hook pipe";
        return false;
    }

    std::string response;
    char buf[4096];
    const ULONGLONG readDeadline = GetTickCount64() + ioTimeoutMs;
    while (true) {
        const ULONGLONG now = GetTickCount64();
        if (now >= readDeadline) {
            CloseHandle(ioEvent);
            CloseHandle(pipe);
            outError = "Timed out waiting for response from hook pipe";
            return false;
        }

        ResetEvent(ioEvent);
        OVERLAPPED ov{};
        ov.hEvent = ioEvent;
        DWORD bytesRead = 0;
        BOOL ok = ReadFile(pipe, buf, sizeof(buf), &bytesRead, &ov);
        if (!ok) {
            const DWORD err = GetLastError();
            if (err == ERROR_IO_PENDING) {
                DWORD remain = static_cast<DWORD>(readDeadline - now);
                if (WaitForSingleObject(ioEvent, remain) != WAIT_OBJECT_0) {
                    CancelIoEx(pipe, &ov);
                    DWORD cancelDummy = 0;
                    GetOverlappedResult(pipe, &ov, &cancelDummy, TRUE);
                    CloseHandle(ioEvent);
                    CloseHandle(pipe);
                    outError = "Timed out reading response from hook pipe";
                    return false;
                }
                if (!GetOverlappedResult(pipe, &ov, &bytesRead, FALSE)) {
                    break;
                }
            } else {
                break;
            }
        }
        if (bytesRead == 0) break;

        response.append(buf, static_cast<size_t>(bytesRead));
        size_t nl = response.find('\n');
        if (nl != std::string::npos) {
            response.resize(nl);
            if (!response.empty() && response.back() == '\r') response.pop_back();
            outResponse = std::move(response);
            CloseHandle(ioEvent);
            CloseHandle(pipe);
            return true;
        }
    }

    CloseHandle(ioEvent);
    CloseHandle(pipe);
    outError = response.empty()
        ? "Hook pipe closed before returning a response"
        : "Hook pipe closed before complete NDJSON response";
    return false;
}

class CinemaMcdkPlugin final : public mcdk::Plugin {
public:
    void onRegister(mcdk::Context& ctx) override {
        mHookDllPath = (std::filesystem::path(getCurrentModuleDirectory()) / proto::kHookDllName).wstring();

        ctx.console().info("[NEMC-Cinema] Registered MCDK plugin v" + std::string(proto::kPluginVersion));

        // 1. Track game PID on launch finish (NEVER subscribe to GameProcessCreate so mcdev-lane-shim is unaffected!).
        ctx.events().on<mcdk::ev::GameLaunchFinish>([this, &ctx](const mcdk::ev::GameLaunchFinish& e) {
            mGamePid.store(e.pid, std::memory_order_release);
            mInjected.store(false, std::memory_order_release);
            ctx.console().info("[NEMC-Cinema] Game launched (pid=" + std::to_string(e.pid) + ")");
        });

        // 2. Inject hook DLL once game IPC connects (game DXGI/D3D11 is initialized cleanly by then).
        ctx.events().on<mcdk::ev::IpcClientConnected>([this, &ctx](const mcdk::ev::IpcClientConnected&) {
            const uint32_t pid = resolveGamePid(ctx);
            if (pid == 0) return;
            std::string err;
            if (ensureHookInjected(ctx, pid, err)) {
                ctx.console().info("[NEMC-Cinema] Hook DLL attached to pid=" + std::to_string(pid));
            } else {
                ctx.console().warn("[NEMC-Cinema] Hook DLL injection deferred/failed: " + err);
            }
        });

        // 3. Clean up on game exit.
        ctx.events().on<mcdk::ev::GameExit>(mcdk::Dispatch::Sync, [this, &ctx](const mcdk::ev::GameExit& e) {
            if (mGamePid.load(std::memory_order_acquire) == e.pid || e.pid == 0) {
                mGamePid.store(0, std::memory_order_release);
                mInjected.store(false, std::memory_order_release);
            }
            ctx.console().info("[NEMC-Cinema] Game exited (pid=" + std::to_string(e.pid) +
                               ", code=" + std::to_string(e.exitCode) + ")");
        });

        // 4. Register MCP tools via addTool() (required when loaded via direct DLL path).
        ctx.events().on<mcdk::ev::McpRegisterBefore>([this, &ctx](const mcdk::ev::McpRegisterBefore&) {
            registerTools(ctx);
        });
    }

    void onShutdown(mcdk::Context& ctx) override {
        const uint32_t pid = mGamePid.load(std::memory_order_acquire);
        if (pid != 0 && mInjected.load(std::memory_order_acquire)) {
            std::string resp;
            std::string err;
            sendPipeRequest(pid, proto::kToolStopCapture, "{}", resp, err, 500, 5000);
            sendPipeRequest(pid, proto::kToolStopAudioCapture, "{}", resp, err, 500, 3000);
            sendPipeRequest(pid, proto::kToolFrameStepMode, "{\"enabled\":false}", resp, err, 500, 2000);
            sendPipeRequest(pid, proto::kToolSetTimeScale, "{\"scale\":1.0}", resp, err, 500, 2000);
        }
        mGamePid.store(0, std::memory_order_release);
        mInjected.store(false, std::memory_order_release);
        ctx.console().info("[NEMC-Cinema] Shutdown complete");
    }

private:
    uint32_t resolveGamePid(mcdk::Context& ctx) {
        uint32_t pid = mGamePid.load(std::memory_order_acquire);
        if (pid == 0) {
            const auto sess = ctx.info().session();
            if (sess.gamePid != 0) {
                pid = sess.gamePid;
                mGamePid.store(pid, std::memory_order_release);
            }
        }
        return pid;
    }

    bool ensureHookInjected(mcdk::Context& ctx, uint32_t pid, std::string& outError) {
        std::lock_guard<std::mutex> lock(mInjectMutex);
        if (pid == 0) {
            outError = "No active game process";
            return false;
        }
        if (mInjected.load(std::memory_order_acquire) && isModuleLoadedInProcess(pid, proto::kHookDllName)) {
            return true;
        }
        if (!injectDllIntoProcess(pid, mHookDllPath, outError)) {
            setLastError(outError);
            return false;
        }
        mInjected.store(true, std::memory_order_release);
        setLastError("");
        return true;
    }

    void setLastError(const std::string& err) {
        std::lock_guard<std::mutex> lock(mErrMutex);
        mLastError = err;
    }

    std::string invokeHookTool(
        mcdk::Context& ctx,
        std::string_view method,
        std::string_view argsJson,
        DWORD ioTimeoutMs = 15000
    ) {
        const uint32_t pid = resolveGamePid(ctx);
        if (pid == 0) {
            if (method == proto::kToolStatus) {
                return makeDetachedStatusResponse(0, "Game process is not running");
            }
            return makeErrorResponse("Game process is not running");
        }

        std::string err;
        if (!ensureHookInjected(ctx, pid, err)) {
            if (method == proto::kToolStatus) {
                return makeDetachedStatusResponse(pid, err);
            }
            return makeErrorResponse(err);
        }

        std::string response;
        if (!sendPipeRequest(pid, method, argsJson, response, err, 2500, ioTimeoutMs)) {
            setLastError(err);
            if (method == proto::kToolStatus) {
                return makeDetachedStatusResponse(pid, err);
            }
            return makeErrorResponse(err);
        }
        return response;
    }

    void registerTools(mcdk::Context& ctx) {
        // 1. cinema_status
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolStatus;
            desc.description = "查询当前运行游戏进程的 NEMC-Cinema 原生 GPU 录制（RenderDragon DX12/DX11、OpenGL）与虚拟时钟运行状态，包括分辨率、录制进度、丢帧数与时间倍率。";
            desc.inputSchema = R"({"type":"object","properties":{},"additionalProperties":false})";
            desc.annotations.title      = "查询 Cinema 原生录制状态";
            desc.annotations.readOnly   = true;
            desc.annotations.idempotent = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolStatus, args, 5000);
            });
        }

        // 2. cinema_start_capture
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolStartCapture;
            desc.description = "启动无黄框原生 GPU 帧捕获（RenderDragon DX12/DX11、OpenGL），以 BT.709 色彩标准实时管道编码输出 MP4 视频。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "outputPath": { "type": "string", "description": "输出 .mp4 成片文件的绝对路径" },
                    "fps": { "type": "integer", "minimum": 1, "maximum": 240, "default": 60, "description": "目标输出帧率（如 30、60、120）" },
                    "codec": { "type": "string", "enum": ["hevc_nvenc", "h264_nvenc", "libx264"], "default": "h264_nvenc", "description": "视频编码器：hevc_nvenc / h264_nvenc（硬件加速，失败时自动回退 libx264）或 libx264" },
                    "bitrateKbps": { "type": "integer", "minimum": 0, "default": 0, "description": "目标码率（Kbps），填 0 表示按 CRF/CQ 质量优先模式动态分配码率" },
                    "crf": { "type": "integer", "minimum": 1, "maximum": 51, "default": 16, "description": "恒定画质参数（越小画质越高，商业宣发推荐 14~18）" },
                    "ffmpegPath": { "type": "string", "description": "可选：自定义 ffmpeg 可执行文件路径，留空时自动从系统 PATH 查找" },
                    "timeScale": { "type": "number", "minimum": 0.05, "maximum": 4.0, "description": "可选：录制启动时同步设置游戏虚拟时钟倍率（0.05~4.0，如 0.5 表示 0.5x 慢动作渲染）" },
                    "frameStep": { "type": "boolean", "description": "可选：是否同步开启锁步定步长逐帧模式（每渲染一帧推进精确 1/fps 虚拟时间，不阻塞 IPC）" },
                    "zeroDrop": { "type": "boolean", "default": true, "description": "是否启用零丢帧保护（默认开启；队列满时渲染线程短暂等待空槽而非直接丢帧）" },
                    "outputWidth": { "type": "integer", "minimum": 0, "maximum": 7680, "default": 0, "description": "可选：目标输出视频宽度（像素），填 0 表示保持游戏窗口原生分辨率；非 0 时使用双三次（bicubic）等比缩放" },
                    "outputHeight": { "type": "integer", "minimum": 0, "maximum": 4320, "default": 0, "description": "可选：目标输出视频高度（像素），填 0 表示保持游戏窗口原生分辨率；非 0 时使用双三次（bicubic）等比缩放" },
                    "letterboxAspect": { "type": "number", "minimum": 0, "maximum": 4.0, "default": 0, "description": "可选：电影宽银幕遮幅宽高比（如 2.39 添加上下 2.39:1 电影黑边，0 表示关闭遮幅）" },
                    "captureBackend": { "type": "string", "enum": ["auto", "d3d12", "d3d11", "opengl"], "default": "auto", "description": "可选：原生画面捕获后端（auto 自动检测、d3d12 为 RenderDragon DX12、d3d11 为 RenderDragon DX11、opengl 为网易旧版 OpenGL）" },
                    "maxFrames": { "type": "integer", "minimum": 0, "default": 0, "description": "可选：精确最大捕获帧数（0 表示不限制；>0 时达到该帧数立即自动停止入队并刷出在途帧，彻底消除片尾拖尾）" },
                    "watchdogMs": { "type": "number", "minimum": 100, "maximum": 15000, "default": 1500, "description": "可选：锁步模式低帧率看门狗阈值（毫秒，默认 1500ms，重光影/PBR 场景可设 3000~5000ms，防止重帧触发时钟跳变）" },
                    "capturePipeline": { "type": "string", "enum": ["pipe", "nvenc_zerocopy", "auto"], "default": "pipe", "description": "可选：编码加速管线。pipe 为标准管道（全显卡兼容，GPU 回读 + FFmpeg 编码）；nvenc_zerocopy 为显存零拷贝直编（NVIDIA NVENC 进程内硬件编码，零 PCIe 回读，失败时自动回退 pipe 并在 fallbackReason 说明原因）；auto 与 nvenc_zerocopy 相同" },
                    "fastStop": { "type": "boolean", "default": true, "description": "可选：极速停录（默认开启；输出分片 MP4，停止录制时无需二次搬移整个文件即可立即完成封装）" }
                },
                "required": ["outputPath"],
                "additionalProperties": true
            })";
            desc.annotations.title = "开始 Cinema 原生录制";
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolStartCapture, args, 10000);
            });
        }

        // 3. cinema_stop_capture
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolStopCapture;
            desc.description = "停止当前原生 GPU 录制，刷出全部在途 GPU 帧与队列缓存，等待 FFmpeg 完整写入 MP4 索引并返回成片信息。";
            desc.inputSchema = R"({"type":"object","properties":{},"additionalProperties":false})";
            desc.annotations.title = "停止 Cinema 原生录制";
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolStopCapture, args, 20000);
            });
        }

        // 4. cinema_set_time_scale
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolSetTimeScale;
            desc.description = "设置游戏进程单调递增 Win32 虚拟时钟的时间流速倍率（范围 0.05~4.0，用于慢动作高精度渲染或延时摄影）。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "scale": { "type": "number", "minimum": 0.05, "maximum": 4.0, "description": "时间倍率：1.0 为正常速度，<1.0 为慢动作，>1.0 为加速（自动限幅在 0.05~4.0）" }
                },
                "required": ["scale"],
                "additionalProperties": false
            })";
            desc.annotations.title      = "设置虚拟时钟倍率";
            desc.annotations.idempotent = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolSetTimeScale, args, 5000);
            });
        }

        // 5. cinema_framestep_mode
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolFrameStepMode;
            desc.description = "开启或关闭锁步定步长虚拟时钟模式（每渲染一帧精确推进 1/fps 游戏时间且永不冻结 IPC，适合重光影逐帧渲染）。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "enabled": { "type": "boolean", "description": "true 开启锁步逐帧模式，false 恢复正常虚拟时钟模式" },
                    "fps": { "type": "number", "minimum": 1, "maximum": 240, "default": 60, "description": "锁步模式每帧推进的时间基准帧率（默认 60）" },
                    "watchdogMs": { "type": "number", "minimum": 100, "maximum": 15000, "default": 500, "description": "可选：锁步低帧率看门狗阈值（毫秒，范围 100~15000，开启录制时默认 1500ms）" }
                },
                "required": ["enabled"],
                "additionalProperties": false
            })";
            desc.annotations.title      = "切换锁步逐帧模式";
            desc.annotations.idempotent = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolFrameStepMode, args, 5000);
            });
        }

        // 6. cinema_step_frame
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolStepFrame;
            desc.description = "在锁步逐帧模式下等待并确认渲染器完成指定数量的锁步帧捕获与虚拟时钟推进。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "count": { "type": "integer", "minimum": 1, "maximum": 600, "default": 1, "description": "等待推进并捕获的锁步帧数（默认 1，上限 600）" }
                },
                "additionalProperties": false
            })";
            desc.annotations.title = "推进 Cinema 锁步帧";
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolStepFrame, args, 30000);
            });
        }

        // 7. cinema_set_capture_backend
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolSetCaptureBackend;
            desc.description = "动态切换原生 GPU 画面捕获后端（支持自动检测 auto、RenderDragon DX12 d3d12、RenderDragon DX11 d3d11 与 OpenGL opengl），录制进行中禁止切换。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "backend": { "type": "string", "enum": ["auto", "d3d12", "d3d11", "opengl"], "description": "目标捕获后端：auto（自动检测，推荐）、d3d12（RenderDragon DX12）、d3d11（RenderDragon DX11）、opengl（网易旧版 OpenGL）" }
                },
                "required": ["backend"],
                "additionalProperties": false
            })";
            desc.annotations.title      = "切换 Cinema 捕获后端";
            desc.annotations.idempotent = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolSetCaptureBackend, args, 5000);
            });
        }

        // 8. cinema_focus_window
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolFocusWindow;
            desc.description = "将当前 Minecraft 游戏窗口置于前台焦点，避免点击预览后手动切窗错过前半段运镜。";
            desc.inputSchema = R"({"type":"object","properties":{},"additionalProperties":false})";
            desc.annotations.title      = "置前 Minecraft 游戏窗口";
            desc.annotations.idempotent = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolFocusWindow, args, 3000);
            });
        }

        // 9. cinema_grab_thumbnail
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolGrabThumbnail;
            desc.description = "抓取当前游戏画面轻量缩略图（Base64 Data URL），用于关键帧分镜缩略图预览。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "maxWidth": { "type": "integer", "minimum": 64, "maximum": 320, "default": 240, "description": "缩略图最大宽度（像素，默认 240，上限 320）" },
                    "maxHeight": { "type": "integer", "minimum": 36, "maximum": 180, "default": 135, "description": "缩略图最大高度（像素，默认 135，上限 180）" }
                },
                "additionalProperties": false
            })";
            desc.annotations.title    = "抓取游戏画面缩略图";
            desc.annotations.readOnly = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolGrabThumbnail, args, 5000);
            });
        }

        // 10. cinema_start_audio_capture
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolStartAudioCapture;
            desc.description = "启动游戏音频采集（自动优先 FMOD Master DSP 无损直采，支持 framestep 单遍 NOSOUND_NRT 1:1 音画锁步，自动回退进程级 WASAPI Loopback，写入 48kHz 立体声 WAV）。";
            desc.inputSchema = R"({
                "type": "object",
                "properties": {
                    "outputPath": { "type": "string", "minLength": 1, "description": "输出的 WAV 文件绝对路径" },
                    "sampleRate": { "type": "integer", "minimum": 16000, "maximum": 96000, "default": 48000, "description": "采样率（默认 48000 Hz）" },
                    "channels": { "type": "integer", "minimum": 1, "maximum": 2, "default": 2, "description": "声道数（默认 2 立体声）" },
                    "processOnly": { "type": "boolean", "default": true, "description": "WASAPI 回退模式下是否仅采集 Minecraft 目标进程音频（默认 true）" },
                    "audioSource": { "type": "string", "enum": ["auto", "fmod", "wasapi"], "default": "auto", "description": "音频采集源：auto（优先 FMOD DSP，不可用时回退 WASAPI）、fmod（强制 FMOD Master DSP）、wasapi（强制进程回环）" },
                    "nrtLockstep": { "type": "boolean", "default": false, "description": "是否启用 FMOD NOSOUND_NRT 逐帧锁步离线混音（framestep 模式单遍 1:1 音画同步）" },
                    "stepFps": { "type": "number", "minimum": 15, "maximum": 240, "default": 60, "description": "逐帧锁步模式下的目标视频帧率（默认 60）" }
                },
                "required": ["outputPath"],
                "additionalProperties": false
            })";
            desc.annotations.title = "启动游戏音频采集";
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolStartAudioCapture, args, 12000);
            });
        }

        // 11. cinema_stop_audio_capture
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolStopAudioCapture;
            desc.description = "停止游戏音频采集、补齐 WAV 文件头（若启用了 NRT 锁步则无损恢复 WASAPI 输出）并返回写入帧数、时长与峰值/均方根电平。";
            desc.inputSchema = R"({"type":"object","properties":{},"additionalProperties":false})";
            desc.annotations.title = "停止游戏音频采集";
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolStopAudioCapture, args, 10000);
            });
        }

        // 12. cinema_audio_status
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolAudioStatus;
            desc.description = "查询当前音频采集器的录制状态、采集引擎（fmod_dsp / fmod_nrt / process_loopback / system_loopback）与实时电平。";
            desc.inputSchema = R"({"type":"object","properties":{},"additionalProperties":false})";
            desc.annotations.title    = "查询音频采集状态";
            desc.annotations.readOnly = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolAudioStatus, args, 4000);
            });
        }

        // 13. cinema_fmod_probe
        {
            mcdk::ToolDesc desc;
            desc.name        = proto::kToolFmodProbe;
            desc.description = "探测游戏内 FMOD 音频引擎状态（版本、当前输出驱动、采样率、DSP 缓冲区与 NRT 锁步统计）。";
            desc.inputSchema = R"({"type":"object","properties":{},"additionalProperties":false})";
            desc.annotations.title    = "探测 FMOD 音频引擎";
            desc.annotations.readOnly = true;
            ctx.mcp().addTool(desc, [this, &ctx](std::string_view args, std::string_view) {
                return invokeHookTool(ctx, proto::kToolFmodProbe, args, 4000);
            });
        }
    }

    std::wstring          mHookDllPath;
    std::atomic<uint32_t> mGamePid{0};
    std::atomic<bool>     mInjected{false};
    std::mutex            mInjectMutex;
    std::mutex            mErrMutex;
    std::string           mLastError;
};

} // namespace

MCDK_PLUGIN(CinemaMcdkPlugin, nemc_cinema::proto::kPluginId, nemc_cinema::proto::kPluginVersion);
