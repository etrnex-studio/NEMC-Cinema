#include "pipe_server.hpp"
#include "dxgi_capture.hpp"
#include "virtual_clock.hpp"
#include "../common/json_mini.hpp"
#include "../common/protocol.hpp"

#include <algorithm>
#include <string>
#include <vector>

namespace nemc_cinema::hook {

namespace {

struct ClientContext {
    PipeServer* server;
    HANDLE      pipe;
};

std::string buildErrorJson(const std::string& msg) {
    json::Value out = json::Value::makeObject();
    out["ok"]    = json::Value::makeBool(false);
    out["error"] = json::Value::makeString(msg);
    return json::dump(out);
}

void putTelemetry(json::Value& out, const CaptureTelemetry& t) {
    out["avgFrameGapMs"]     = json::Value::makeNumber(t.avgFrameGapMs);
    out["avgPresentMs"]      = json::Value::makeNumber(t.avgPresentMs);
    out["avgReadbackWaitMs"] = json::Value::makeNumber(t.avgReadbackWaitMs);
    out["avgEncodeWaitMs"]   = json::Value::makeNumber(t.avgEncodeWaitMs);
}

std::string buildStatusJson() {
    const auto st  = DxgiCapture::instance().status();
    const auto clk = VirtualClock::instance().snapshot();

    json::Value out = json::Value::makeObject();
    out["ok"]             = json::Value::makeBool(true);
    out["pid"]            = json::Value::makeInt(static_cast<int64_t>(st.pid));
    out["attached"]       = json::Value::makeBool(true);
    out["hooksInstalled"] = json::Value::makeBool(st.hooksInstalled);
    out["backend"]          = json::Value::makeString(st.backend);
    out["preferredBackend"] = json::Value::makeString(st.preferredBackend);
    out["openglAvailable"]  = json::Value::makeBool(st.openglAvailable);
    out["d3d11Available"]   = json::Value::makeBool(st.d3d11Available);
    out["d3d12Available"]   = json::Value::makeBool(st.d3d12Available);
    out["pixelFormat"]      = json::Value::makeString(st.pixelFormat);
    out["width"]            = json::Value::makeInt(st.width);
    out["height"]         = json::Value::makeInt(st.height);
    out["outputWidth"]    = json::Value::makeInt(st.outputWidth);
    out["outputHeight"]   = json::Value::makeInt(st.outputHeight);
    out["resolution"]     = json::Value::makeString(
        (st.width > 0 && st.height > 0) ? (std::to_string(st.width) + "x" + std::to_string(st.height)) : "0x0"
    );
    out["recording"]      = json::Value::makeBool(st.recording);
    out["framesCaptured"] = json::Value::makeInt(static_cast<int64_t>(st.framesCaptured));
    out["framesWritten"]  = json::Value::makeInt(static_cast<int64_t>(st.framesWritten));
    out["framesDropped"]  = json::Value::makeInt(static_cast<int64_t>(st.framesDropped));
    out["elapsedSec"]     = json::Value::makeNumber(st.elapsedSec);
    out["timeScale"]      = json::Value::makeNumber(st.timeScale);
    out["frameStepMode"]  = json::Value::makeBool(st.frameStepMode);
    out["stepFps"]          = json::Value::makeNumber(clk.stepFps);
    out["steppedFrames"]    = json::Value::makeInt(static_cast<int64_t>(st.steppedFrames));
    out["watchdogMs"]       = json::Value::makeNumber(st.watchdogMs);
    out["watchdogTriggers"] = json::Value::makeInt(static_cast<int64_t>(st.watchdogTriggers));
    out["maxFrames"]        = json::Value::makeInt(static_cast<int64_t>(st.maxFrames));
    out["maxFramesReached"] = json::Value::makeBool(st.maxFramesReached);
    out["virtualTimeSec"]   = json::Value::makeNumber(clk.virtualSec);
    out["codec"]          = json::Value::makeString(st.codec);
    out["outputPath"]     = json::Value::makeString(st.outputPath);
    out["lastError"]      = json::Value::makeString(st.lastError);
    out["zeroDrop"]        = json::Value::makeBool(st.zeroDrop);
    out["queueSlots"]      = json::Value::makeInt(st.queueSlots);
    out["letterboxAspect"] = json::Value::makeNumber(st.letterboxAspect);
    out["pipeName"]       = json::Value::makeString(proto::makePipeNameA(st.pid));
    out["capturePipeline"]   = json::Value::makeString(st.capturePipeline);
    out["activePipeline"]    = json::Value::makeString(st.activePipeline);
    out["zeroCopyAvailable"] = json::Value::makeBool(st.zeroCopyAvailable);
    out["fallbackReason"]    = json::Value::makeString(st.fallbackReason);
    out["fastStop"]          = json::Value::makeBool(st.fastStop);
    putTelemetry(out, st.telemetry);
    return json::dump(out);
}

bool writeAllOverlapped(HANDLE pipe, const std::string& data, HANDLE stopEvent) {
    OVERLAPPED ov{};
    ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!ov.hEvent) return false;

    size_t offset = 0;
    bool ok = true;
    while (offset < data.size()) {
        ResetEvent(ov.hEvent);
        DWORD written = 0;
        DWORD toWrite = static_cast<DWORD>(std::min<size_t>(data.size() - offset, 65536));
        BOOL res = WriteFile(pipe, data.data() + offset, toWrite, &written, &ov);
        if (!res) {
            DWORD err = GetLastError();
            if (err != ERROR_IO_PENDING) {
                ok = false;
                break;
            }
            HANDLE waits[2] = {ov.hEvent, stopEvent};
            DWORD wr = WaitForMultipleObjects(stopEvent ? 2 : 1, waits, FALSE, 5000);
            if (wr != WAIT_OBJECT_0) {
                CancelIoEx(pipe, &ov);
                DWORD cancelDummy = 0;
                GetOverlappedResult(pipe, &ov, &cancelDummy, TRUE);
                ok = false;
                break;
            }
            if (!GetOverlappedResult(pipe, &ov, &written, FALSE)) {
                ok = false;
                break;
            }
        }
        offset += written;
    }

    CloseHandle(ov.hEvent);
    return ok;
}

} // namespace

PipeServer& PipeServer::instance() {
    static PipeServer sInstance;
    return sInstance;
}

bool PipeServer::start() {
    if (mRunning.exchange(true, std::memory_order_acq_rel)) {
        return true;
    }
    mPipeName  = proto::makePipeNameW(GetCurrentProcessId());
    mStopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!mStopEvent) {
        mRunning.store(false, std::memory_order_release);
        return false;
    }

    mAcceptThread = CreateThread(nullptr, 0, &PipeServer::acceptThreadProc, this, 0, nullptr);
    if (!mAcceptThread) {
        CloseHandle(mStopEvent);
        mStopEvent = nullptr;
        mRunning.store(false, std::memory_order_release);
        return false;
    }
    return true;
}

void PipeServer::stop() {
    if (!mRunning.exchange(false, std::memory_order_acq_rel)) {
        return;
    }
    if (mStopEvent) {
        SetEvent(mStopEvent);
    }
    if (mAcceptThread) {
        WaitForSingleObject(mAcceptThread, 3000);
        CloseHandle(mAcceptThread);
        mAcceptThread = nullptr;
    }
    // Give active client threads a short grace period to exit.
    for (int i = 0; i < 40 && mActiveClients.load(std::memory_order_acquire) > 0; ++i) {
        Sleep(25);
    }
    if (mStopEvent) {
        CloseHandle(mStopEvent);
        mStopEvent = nullptr;
    }
}

DWORD WINAPI PipeServer::acceptThreadProc(LPVOID param) {
    static_cast<PipeServer*>(param)->acceptLoop();
    return 0;
}

void PipeServer::acceptLoop() {
    HANDLE connectEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!connectEvent) return;

    while (mRunning.load(std::memory_order_acquire)) {
        HANDLE pipe = CreateNamedPipeW(
            mPipeName.c_str(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            65536,
            65536,
            0,
            nullptr
        );
        if (pipe == INVALID_HANDLE_VALUE) {
            if (WaitForSingleObject(mStopEvent, 100) == WAIT_OBJECT_0) break;
            continue;
        }

        ResetEvent(connectEvent);
        OVERLAPPED ov{};
        ov.hEvent = connectEvent;

        BOOL connected = ConnectNamedPipe(pipe, &ov);
        if (!connected) {
            DWORD err = GetLastError();
            if (err == ERROR_IO_PENDING) {
                HANDLE waits[2] = {connectEvent, mStopEvent};
                DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
                if (wr != WAIT_OBJECT_0) {
                    CancelIoEx(pipe, &ov);
                    DWORD cancelDummy = 0;
                    GetOverlappedResult(pipe, &ov, &cancelDummy, TRUE);
                    CloseHandle(pipe);
                    break;
                }
                DWORD dummy = 0;
                connected = GetOverlappedResult(pipe, &ov, &dummy, FALSE);
            } else if (err == ERROR_PIPE_CONNECTED) {
                connected = TRUE;
            }
        }

        if (!connected || !mRunning.load(std::memory_order_acquire)) {
            CloseHandle(pipe);
            continue;
        }

        auto* ctx = new ClientContext{this, pipe};
        mActiveClients.fetch_add(1, std::memory_order_acq_rel);
        HANDLE th = CreateThread(nullptr, 0, &PipeServer::clientThreadProc, ctx, 0, nullptr);
        if (th) {
            CloseHandle(th);
        } else {
            mActiveClients.fetch_sub(1, std::memory_order_acq_rel);
            DisconnectNamedPipe(pipe);
            CloseHandle(pipe);
            delete ctx;
        }
    }

    CloseHandle(connectEvent);
}

DWORD WINAPI PipeServer::clientThreadProc(LPVOID param) {
    auto* ctx = static_cast<ClientContext*>(param);
    ctx->server->handleClient(ctx->pipe);
    ctx->server->mActiveClients.fetch_sub(1, std::memory_order_acq_rel);
    delete ctx;
    return 0;
}

void PipeServer::handleClient(HANDLE pipe) {
    HANDLE readEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!readEvent) {
        DisconnectNamedPipe(pipe);
        CloseHandle(pipe);
        return;
    }

    std::string buffer;
    buffer.reserve(4096);
    char chunk[4096];

    while (mRunning.load(std::memory_order_acquire)) {
        ResetEvent(readEvent);
        OVERLAPPED ov{};
        ov.hEvent = readEvent;
        DWORD bytesRead = 0;

        BOOL ok = ReadFile(pipe, chunk, sizeof(chunk), &bytesRead, &ov);
        if (!ok) {
            DWORD err = GetLastError();
            if (err == ERROR_IO_PENDING) {
                HANDLE waits[2] = {readEvent, mStopEvent};
                DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
                if (wr != WAIT_OBJECT_0) {
                    CancelIoEx(pipe, &ov);
                    DWORD cancelDummy = 0;
                    GetOverlappedResult(pipe, &ov, &cancelDummy, TRUE);
                    break;
                }
                if (!GetOverlappedResult(pipe, &ov, &bytesRead, FALSE) || bytesRead == 0) {
                    break;
                }
            } else {
                break;
            }
        } else if (bytesRead == 0) {
            break;
        }

        buffer.append(chunk, static_cast<size_t>(bytesRead));

        size_t nl = 0;
        while ((nl = buffer.find('\n')) != std::string::npos) {
            std::string line = buffer.substr(0, nl);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            buffer.erase(0, nl + 1);

            if (line.empty()) continue;

            std::string reply = handleRequestJson(line);
            reply.push_back('\n');
            if (!writeAllOverlapped(pipe, reply, mStopEvent)) {
                goto done;
            }
        }

        if (buffer.size() > 1024 * 1024) {
            // Prevent unbounded memory growth from malformed client without newline.
            break;
        }
    }

done:
    CloseHandle(readEvent);
    FlushFileBuffers(pipe);
    DisconnectNamedPipe(pipe);
    CloseHandle(pipe);
}

std::string PipeServer::handleRequestJson(const std::string& requestLine) {
    json::Value root;
    if (!json::parse(requestLine, root) || !root.isObject()) {
        return buildErrorJson("Invalid JSON request");
    }

    std::string method = root.getString("method");
    if (method.empty()) method = root.getString("cmd");
    if (method.empty()) method = root.getString("tool");
    if (method.empty()) {
        return buildErrorJson("Missing 'method' field");
    }

    const json::Value* params = root.get("params");
    if (!params) params = root.get("args");
    json::Value emptyObj = json::Value::makeObject();
    if (!params || !params->isObject()) {
        params = &emptyObj;
    }

    if (method == proto::kToolStatus || method == "status") {
        return buildStatusJson();
    }

    if (method == proto::kToolStartCapture || method == "start_capture") {
        StartCaptureRequest req{};
        req.outputPath  = params->getString("outputPath");
        req.fps         = static_cast<int>(params->getInt("fps", proto::kDefaultFps));
        req.codec       = params->getString("codec", "h264_nvenc");
        req.bitrateKbps = static_cast<int>(params->getInt("bitrateKbps", 0));
        req.crf         = static_cast<int>(params->getInt("crf", proto::kDefaultCrf));
        req.ffmpegPath  = params->getString("ffmpegPath");
        if (params->has("timeScale")) {
            req.hasTimeScale = true;
            req.timeScale    = params->getDouble("timeScale", 1.0);
        }
        if (params->has("frameStep")) {
            req.hasFrameStep = true;
            req.frameStep    = params->getBool("frameStep", false);
        }
        req.zeroDrop        = params->getBool("zeroDrop", true);
        req.outputWidth     = static_cast<int>(params->getInt("outputWidth", 0));
        req.outputHeight    = static_cast<int>(params->getInt("outputHeight", 0));
        req.letterboxAspect = params->getDouble("letterboxAspect", 0.0);
        req.captureBackend  = params->getString("captureBackend");
        if (req.captureBackend.empty()) req.captureBackend = params->getString("backend");
        const int64_t mf    = params->getInt("maxFrames", 0);
        req.maxFrames       = mf > 0 ? static_cast<uint64_t>(mf) : 0;
        req.watchdogMs      = params->getDouble("watchdogMs", 0.0);
        req.capturePipeline = params->getString("capturePipeline", "pipe");
        req.fastStop        = params->getBool("fastStop", true);

        std::string err;
        if (!DxgiCapture::instance().startCapture(req, err)) {
            return buildErrorJson(err);
        }

        const auto st = DxgiCapture::instance().status();
        json::Value out = json::Value::makeObject();
        out["ok"]            = json::Value::makeBool(true);
        out["recording"]     = json::Value::makeBool(true);
        out["outputPath"]    = json::Value::makeString(st.outputPath);
        out["codec"]           = json::Value::makeString(st.codec);
        out["backend"]         = json::Value::makeString(st.backend);
        out["pixelFormat"]     = json::Value::makeString(st.pixelFormat);
        out["width"]           = json::Value::makeInt(st.width);
        out["height"]        = json::Value::makeInt(st.height);
        out["outputWidth"]   = json::Value::makeInt(st.outputWidth);
        out["outputHeight"]  = json::Value::makeInt(st.outputHeight);
        out["fps"]           = json::Value::makeInt(req.fps);
        out["timeScale"]     = json::Value::makeNumber(st.timeScale);
        out["frameStepMode"] = json::Value::makeBool(st.frameStepMode);
        out["zeroDrop"]        = json::Value::makeBool(st.zeroDrop);
        out["queueSlots"]      = json::Value::makeInt(st.queueSlots);
        out["letterboxAspect"] = json::Value::makeNumber(st.letterboxAspect);
        out["maxFrames"]       = json::Value::makeInt(static_cast<int64_t>(st.maxFrames));
        out["watchdogMs"]      = json::Value::makeNumber(st.watchdogMs);
        out["capturePipeline"] = json::Value::makeString(st.capturePipeline);
        out["activePipeline"]  = json::Value::makeString(st.activePipeline);
        out["fallbackReason"]  = json::Value::makeString(st.fallbackReason);
        out["fastStop"]        = json::Value::makeBool(st.fastStop);
        return json::dump(out);
    }

    if (method == proto::kToolStopCapture || method == "stop_capture") {
        StopCaptureResult res = DxgiCapture::instance().stopCapture();
        json::Value out = json::Value::makeObject();
        out["ok"]             = json::Value::makeBool(res.ok);
        out["outputPath"]     = json::Value::makeString(res.outputPath);
        out["codec"]          = json::Value::makeString(res.codecUsed);
        out["framesWritten"]  = json::Value::makeInt(static_cast<int64_t>(res.framesWritten));
        out["framesCaptured"] = json::Value::makeInt(static_cast<int64_t>(res.framesCaptured));
        out["framesDropped"]    = json::Value::makeInt(static_cast<int64_t>(res.framesDropped));
        out["watchdogTriggers"] = json::Value::makeInt(static_cast<int64_t>(res.watchdogTriggers));
        out["maxFramesReached"] = json::Value::makeBool(res.maxFramesReached);
        out["durationSec"]      = json::Value::makeNumber(res.durationSec);
        out["bytes"]          = json::Value::makeInt(static_cast<int64_t>(res.bytes));
        out["activePipeline"] = json::Value::makeString(res.activePipeline);
        out["fallbackReason"] = json::Value::makeString(res.fallbackReason);
        out["fastStop"]       = json::Value::makeBool(res.fastStop);
        putTelemetry(out, res.telemetry);
        if (!res.error.empty()) {
            out["error"] = json::Value::makeString(res.error);
        }
        return json::dump(out);
    }

    if (method == proto::kToolSetTimeScale || method == "set_time_scale") {
        double scale = params->getDouble("scale", 1.0);
        double applied = DxgiCapture::instance().setTimeScale(scale);
        json::Value out = json::Value::makeObject();
        out["ok"]        = json::Value::makeBool(true);
        out["timeScale"] = json::Value::makeNumber(applied);
        return json::dump(out);
    }

    if (method == proto::kToolFrameStepMode || method == "framestep_mode") {
        bool enabled      = params->getBool("enabled", false);
        double fps        = params->getDouble("fps", static_cast<double>(proto::kDefaultFps));
        double watchdogMs = params->getDouble("watchdogMs", 0.0);
        DxgiCapture::instance().setFrameStepMode(enabled, fps, watchdogMs);
        const auto clk = VirtualClock::instance().snapshot();
        json::Value out = json::Value::makeObject();
        out["ok"]               = json::Value::makeBool(true);
        out["frameStepMode"]    = json::Value::makeBool(clk.frameStepMode);
        out["fps"]              = json::Value::makeNumber(clk.stepFps);
        out["watchdogMs"]       = json::Value::makeNumber(clk.watchdogMs);
        out["watchdogTriggers"] = json::Value::makeInt(static_cast<int64_t>(clk.watchdogTriggers));
        return json::dump(out);
    }

    if (method == proto::kToolStepFrame || method == "step_frame") {
        int count = static_cast<int>(params->getInt("count", 1));
        uint64_t stepped = 0;
        uint64_t captured = 0;
        std::string err;
        bool ok = DxgiCapture::instance().stepFrames(count, stepped, captured, err);
        const auto clk = VirtualClock::instance().snapshot();
        json::Value out = json::Value::makeObject();
        out["ok"]             = json::Value::makeBool(ok);
        out["steppedFrames"]  = json::Value::makeInt(static_cast<int64_t>(stepped));
        out["framesCaptured"] = json::Value::makeInt(static_cast<int64_t>(captured));
        out["virtualTimeSec"] = json::Value::makeNumber(clk.virtualSec);
        if (!ok && !err.empty()) {
            out["error"] = json::Value::makeString(err);
        }
        return json::dump(out);
    }

    if (method == proto::kToolSetCaptureBackend || method == "set_capture_backend" || method == "set_backend") {
        std::string reqBackend = params->getString("backend");
        if (reqBackend.empty()) reqBackend = params->getString("captureBackend", "auto");
        std::string applied;
        std::string err;
        if (!DxgiCapture::instance().setCaptureBackend(reqBackend, applied, err)) {
            return buildErrorJson(err);
        }
        const auto st = DxgiCapture::instance().status();
        json::Value out = json::Value::makeObject();
        out["ok"]               = json::Value::makeBool(true);
        out["preferredBackend"] = json::Value::makeString(applied);
        out["backend"]          = json::Value::makeString(st.backend);
        out["openglAvailable"]  = json::Value::makeBool(st.openglAvailable);
        out["d3d11Available"]   = json::Value::makeBool(st.d3d11Available);
        out["d3d12Available"]   = json::Value::makeBool(st.d3d12Available);
        out["pixelFormat"]      = json::Value::makeString(st.pixelFormat);
        return json::dump(out);
    }

    return buildErrorJson("Unknown method: " + method);
}

} // namespace nemc_cinema::hook
