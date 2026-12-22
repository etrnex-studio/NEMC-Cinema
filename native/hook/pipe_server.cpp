#include "pipe_server.hpp"
#include "audio_capture.hpp"
#include "dxgi_capture.hpp"
#include "fmod_capture.hpp"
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

std::string buildStatusJson(int lastAudioBackend) {
    const auto st  = DxgiCapture::instance().status();
    const auto clk = VirtualClock::instance().snapshot();
    const auto wasapiSt = AudioCapture::instance().status();
    const bool useFmodStatus =
        FmodCapture::instance().isRecording() ||
        (!wasapiSt.recording && lastAudioBackend == 1);
    const auto aud = useFmodStatus
                         ? FmodCapture::instance().status()
                         : wasapiSt;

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
    out["audioRecording"]    = json::Value::makeBool(aud.recording);
    out["audioMode"]         = json::Value::makeString(aud.captureMode);
    out["fmodAvailable"]     = json::Value::makeBool(FmodCapture::instance().isSystemAvailable());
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
    // Give active client threads a grace period to exit before closing mStopEvent.
    for (int i = 0; i < 200 && mActiveClients.load(std::memory_order_acquire) > 0; ++i) {
        Sleep(25);
    }
    if (mStopEvent && mActiveClients.load(std::memory_order_acquire) == 0) {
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
        return buildStatusJson(mLastAudioBackend.load(std::memory_order_acquire));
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

    if (method == proto::kToolFocusWindow || method == "focus_window") {
        std::string err;
        if (!DxgiCapture::instance().focusGameWindow(err)) {
            return buildErrorJson(err);
        }
        json::Value out = json::Value::makeObject();
        out["ok"]      = json::Value::makeBool(true);
        out["focused"] = json::Value::makeBool(true);
        return json::dump(out);
    }

    if (method == proto::kToolGrabThumbnail || method == "grab_thumbnail") {
        const int maxW = static_cast<int>(params->getInt("maxWidth", 240));
        const int maxH = static_cast<int>(params->getInt("maxHeight", 135));
        std::string dataUrl;
        int w = 0, h = 0;
        std::string err;
        if (!DxgiCapture::instance().grabThumbnail(maxW, maxH, dataUrl, w, h, err)) {
            return buildErrorJson(err);
        }
        json::Value out = json::Value::makeObject();
        out["ok"]      = json::Value::makeBool(true);
        out["width"]   = json::Value::makeInt(w);
        out["height"]  = json::Value::makeInt(h);
        out["dataUrl"] = json::Value::makeString(dataUrl);
        return json::dump(out);
    }

    if (method == proto::kToolFmodProbe || method == "fmod_probe") {
        const auto p = FmodCapture::instance().probe();
        json::Value out = json::Value::makeObject();
        out["ok"]              = json::Value::makeBool(true);
        out["fmodLoaded"]      = json::Value::makeBool(p.fmodLoaded);
        out["hookInstalled"]   = json::Value::makeBool(p.hookInstalled);
        out["systemCaptured"]  = json::Value::makeBool(p.systemCaptured);
        out["systemPtr"]       = json::Value::makeInt(static_cast<int64_t>(p.systemPtr));
        out["version"]         = json::Value::makeInt(static_cast<int64_t>(p.version));
        out["versionHex"]      = json::Value::makeString(p.versionHex);
        out["outputType"]      = json::Value::makeInt(p.outputType);
        out["outputTypeName"]  = json::Value::makeString(p.outputTypeName);
        out["sampleRate"]      = json::Value::makeInt(p.sampleRate);
        out["speakerMode"]     = json::Value::makeInt(p.speakerMode);
        out["numRawSpeakers"]  = json::Value::makeInt(p.numRawSpeakers);
        out["dspBufferLen"]    = json::Value::makeInt(static_cast<int64_t>(p.dspBufferLen));
        out["dspNumBuffers"]   = json::Value::makeInt(p.dspNumBuffers);
        out["updateCalls"]     = json::Value::makeInt(static_cast<int64_t>(p.updateCalls));
        out["updateThreadId"]  = json::Value::makeInt(static_cast<int64_t>(p.updateThreadId));
        out["recording"]       = json::Value::makeBool(p.recording);
        out["nrtActive"]       = json::Value::makeBool(p.nrtActive);
        out["nrtMixCalls"]     = json::Value::makeInt(static_cast<int64_t>(p.nrtMixCalls));
        out["nrtSkippedCalls"] = json::Value::makeInt(static_cast<int64_t>(p.nrtSkippedCalls));
        out["lastError"]       = json::Value::makeString(p.lastError);
        return json::dump(out);
    }

    if (method == proto::kToolStartAudioCapture || method == "start_audio_capture") {
        if (FmodCapture::instance().isRecording() || AudioCapture::instance().status().recording) {
            return buildErrorJson("Audio capture is already active");
        }
        const std::string outputPath  = params->getString("outputPath");
        const std::string audioSource = params->getString("audioSource", "auto"); // "auto" | "fmod" | "wasapi"
        const bool        nrtLockstep = params->getBool("nrtLockstep", false);
        const double      stepFps     = params->getDouble("stepFps", 60.0);

        bool useFmod = false;
        if (audioSource == "fmod" || nrtLockstep) {
            useFmod = true;
        } else if (audioSource == "auto") {
            const auto p = FmodCapture::instance().probe();
            useFmod = p.systemCaptured;
        }

        if (useFmod) {
            FmodCaptureConfig fcfg{};
            fcfg.outputPath  = outputPath;
            fcfg.nrtLockstep = nrtLockstep;
            fcfg.stepFps     = stepFps;
            std::string fmodErr;
            if (FmodCapture::instance().startCapture(fcfg, fmodErr)) {
                mLastAudioBackend.store(1, std::memory_order_release);
                const auto ast = FmodCapture::instance().status();
                json::Value out = json::Value::makeObject();
                out["ok"]          = json::Value::makeBool(true);
                out["recording"]   = json::Value::makeBool(ast.recording);
                out["captureMode"] = json::Value::makeString(ast.captureMode);
                out["sampleRate"]  = json::Value::makeInt(ast.sampleRate);
                out["channels"]    = json::Value::makeInt(ast.channels);
                out["outputPath"]  = json::Value::makeString(ast.outputPath);
                return json::dump(out);
            }
            if (audioSource == "fmod" || nrtLockstep) {
                return buildErrorJson(fmodErr);
            }
            // In "auto" realtime mode, gracefully fall through to WASAPI process loopback if FMOD failed.
        }

        AudioCaptureConfig cfg{};
        cfg.outputPath  = outputPath;
        cfg.sampleRate  = static_cast<int>(params->getInt("sampleRate", 48000));
        cfg.channels    = static_cast<int>(params->getInt("channels", 2));
        cfg.processOnly = params->getBool("processOnly", true);
        std::string err;
        if (!AudioCapture::instance().startCapture(cfg, err)) {
            return buildErrorJson(err);
        }
        mLastAudioBackend.store(2, std::memory_order_release);
        const auto ast = AudioCapture::instance().status();
        json::Value out = json::Value::makeObject();
        out["ok"]          = json::Value::makeBool(true);
        out["recording"]   = json::Value::makeBool(ast.recording);
        out["captureMode"] = json::Value::makeString(ast.captureMode);
        out["sampleRate"]  = json::Value::makeInt(ast.sampleRate);
        out["channels"]    = json::Value::makeInt(ast.channels);
        out["outputPath"]  = json::Value::makeString(ast.outputPath);
        return json::dump(out);
    }

    if (method == proto::kToolStopAudioCapture || method == "stop_audio_capture") {
        const bool wasapiRec = AudioCapture::instance().status().recording;
        const bool stopFmod =
            FmodCapture::instance().isRecording() ||
            (!wasapiRec && mLastAudioBackend.load(std::memory_order_acquire) == 1);
        const auto sum = stopFmod
                             ? FmodCapture::instance().stopCapture()
                             : AudioCapture::instance().stopCapture();
        json::Value out = json::Value::makeObject();
        out["ok"]            = json::Value::makeBool(sum.ok);
        out["captureMode"]   = json::Value::makeString(sum.captureMode);
        out["outputPath"]    = json::Value::makeString(sum.outputPath);
        out["sampleRate"]    = json::Value::makeInt(sum.sampleRate);
        out["channels"]      = json::Value::makeInt(sum.channels);
        out["bitsPerSample"] = json::Value::makeInt(sum.bitsPerSample);
        out["framesWritten"] = json::Value::makeInt(static_cast<int64_t>(sum.framesWritten));
        out["bytesWritten"]  = json::Value::makeInt(static_cast<int64_t>(sum.bytesWritten));
        out["durationSec"]   = json::Value::makeNumber(sum.durationSec);
        out["peakDb"]        = json::Value::makeNumber(sum.peakDb);
        out["rmsDb"]         = json::Value::makeNumber(sum.rmsDb);
        if (!sum.ok && !sum.error.empty()) {
            out["error"] = json::Value::makeString(sum.error);
        }
        return json::dump(out);
    }

    if (method == proto::kToolAudioStatus || method == "audio_status") {
        const auto wasapiSt = AudioCapture::instance().status();
        const bool useFmodStatus =
            FmodCapture::instance().isRecording() ||
            (!wasapiSt.recording && mLastAudioBackend.load(std::memory_order_acquire) == 1);
        const auto ast = useFmodStatus
                             ? FmodCapture::instance().status()
                             : wasapiSt;
        json::Value out = json::Value::makeObject();
        out["ok"]            = json::Value::makeBool(true);
        out["recording"]     = json::Value::makeBool(ast.recording);
        out["captureMode"]   = json::Value::makeString(ast.captureMode);
        out["outputPath"]    = json::Value::makeString(ast.outputPath);
        out["sampleRate"]    = json::Value::makeInt(ast.sampleRate);
        out["channels"]      = json::Value::makeInt(ast.channels);
        out["framesWritten"] = json::Value::makeInt(static_cast<int64_t>(ast.framesWritten));
        out["bytesWritten"]  = json::Value::makeInt(static_cast<int64_t>(ast.bytesWritten));
        out["durationSec"]   = json::Value::makeNumber(ast.durationSec);
        out["peakDb"]        = json::Value::makeNumber(ast.peakDb);
        out["rmsDb"]         = json::Value::makeNumber(ast.rmsDb);
        out["lastError"]     = json::Value::makeString(ast.lastError);
        return json::dump(out);
    }

    return buildErrorJson("Unknown method: " + method);
}

} // namespace nemc_cinema::hook
