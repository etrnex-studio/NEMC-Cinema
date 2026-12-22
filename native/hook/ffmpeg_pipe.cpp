#include "ffmpeg_pipe.hpp"

#include <algorithm>
#include <cmath>
#include <filesystem>
#include <vector>

namespace nemc_cinema::hook {

namespace {

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed);
    return out;
}

std::wstring quoteArg(const std::wstring& arg) {
    if (arg.empty()) return L"\"\"";
    bool needsQuotes = arg.find_first_of(L" \t\n\v\"") != std::wstring::npos;
    if (!needsQuotes) return arg;
    std::wstring out = L"\"";
    size_t backslashes = 0;
    for (wchar_t c : arg) {
        if (c == L'\\') {
            ++backslashes;
        } else if (c == L'"') {
            out.append(backslashes * 2 + 1, L'\\');
            out.push_back(L'"');
            backslashes = 0;
        } else {
            if (backslashes > 0) {
                out.append(backslashes, L'\\');
                backslashes = 0;
            }
            out.push_back(c);
        }
    }
    if (backslashes > 0) {
        out.append(backslashes * 2, L'\\');
    }
    out.push_back(L'"');
    return out;
}

bool isNvencCodec(const std::string& codec) {
    return codec == "hevc_nvenc" || codec == "h264_nvenc";
}

std::string normalizeCodec(const std::string& codec) {
    if (codec == "hevc_nvenc" || codec == "h264_nvenc" || codec == "libx264") {
        return codec;
    }
    if (codec == "hevc" || codec == "h265") return "hevc_nvenc";
    if (codec == "h264" || codec == "nvenc") return "h264_nvenc";
    if (codec == "x264" || codec == "software") return "libx264";
    return "libx264";
}

std::wstring buildMovFlags(const FfmpegConfig& cfg) {
    return cfg.fastStop ? L"+frag_keyframe+empty_moov+default_base_moof" : L"+faststart";
}

std::wstring buildMuxOnlyCommandLine(const FfmpegConfig& cfg) {
    std::vector<std::wstring> args;
    std::wstring exe = cfg.ffmpegPath.empty() ? L"ffmpeg.exe" : utf8ToWide(cfg.ffmpegPath);
    const int fps = std::clamp(cfg.fps, 1, 240);
    const bool hevc = (cfg.muxInputFormat != "h264");
    args.push_back(exe);
    args.push_back(L"-y");
    args.push_back(L"-hide_banner");
    args.push_back(L"-loglevel");
    args.push_back(L"warning");
    args.push_back(L"-framerate");
    args.push_back(std::to_wstring(fps));
    args.push_back(L"-f");
    args.push_back(hevc ? L"hevc" : L"h264");
    args.push_back(L"-i");
    args.push_back(L"pipe:0");
    args.push_back(L"-c:v");
    args.push_back(L"copy");
    if (hevc) {
        args.push_back(L"-tag:v");
        args.push_back(L"hvc1");
    }
    args.push_back(L"-colorspace");
    args.push_back(L"bt709");
    args.push_back(L"-color_primaries");
    args.push_back(L"bt709");
    args.push_back(L"-color_trc");
    args.push_back(L"bt709");
    args.push_back(L"-color_range");
    args.push_back(L"tv");
    args.push_back(L"-video_track_timescale");
    args.push_back(std::to_wstring(fps));
    args.push_back(L"-movflags");
    args.push_back(buildMovFlags(cfg));
    args.push_back(utf8ToWide(cfg.outputPath));

    std::wstring cmd;
    for (size_t i = 0; i < args.size(); ++i) {
        if (i > 0) cmd.push_back(L' ');
        cmd += quoteArg(args[i]);
    }
    return cmd;
}

std::wstring buildCommandLine(const FfmpegConfig& cfg, const std::string& codec) {
    if (cfg.muxOnly) {
        return buildMuxOnlyCommandLine(cfg);
    }
    std::vector<std::wstring> args;
    std::wstring exe = cfg.ffmpegPath.empty() ? L"ffmpeg.exe" : utf8ToWide(cfg.ffmpegPath);
    args.push_back(exe);
    args.push_back(L"-y");
    args.push_back(L"-hide_banner");
    args.push_back(L"-loglevel");
    args.push_back(L"warning");
    args.push_back(L"-f");
    args.push_back(L"rawvideo");
    args.push_back(L"-pix_fmt");
    args.push_back(utf8ToWide(cfg.pixelFormat.empty() ? "bgra" : cfg.pixelFormat));
    args.push_back(L"-s");
    args.push_back(std::to_wstring(cfg.width) + L"x" + std::to_wstring(cfg.height));
    args.push_back(L"-r");
    args.push_back(std::to_wstring(std::clamp(cfg.fps, 1, 240)));
    args.push_back(L"-i");
    args.push_back(L"pipe:0");

    // Filtergraph: optional vflip (OpenGL bottom-up), optional bicubic scaling to target outputWidth x outputHeight,
    // exact BT.709 RGB->YUV matrix conversion, even-dimension padding, and BT.709 VUI frame params.
    std::wstring vf;
    if (cfg.vflip) {
        vf = L"vflip";
    }

    const int targetW = (cfg.outputWidth > 0) ? ((cfg.outputWidth + 1) & ~1) : 0;
    const int targetH = (cfg.outputHeight > 0) ? ((cfg.outputHeight + 1) & ~1) : 0;
    const bool doResize = (targetW > 0 && targetH > 0 && (targetW != cfg.width || targetH != cfg.height));
    const int finalW = doResize ? targetW : ((cfg.width + 1) & ~1);
    const int finalH = doResize ? targetH : ((cfg.height + 1) & ~1);

    if (!vf.empty()) vf += L",";
    if (doResize) {
        vf += L"scale=" + std::to_wstring(targetW) + L":" + std::to_wstring(targetH) +
              L":flags=bicubic:force_original_aspect_ratio=decrease:out_color_matrix=bt709:out_range=tv" +
              L",pad=" + std::to_wstring(targetW) + L":" + std::to_wstring(targetH) +
              L":(ow-iw)/2:(oh-ih)/2:black";
    } else {
        vf += L"scale=in_w:in_h:out_color_matrix=bt709:out_range=tv";
        if ((cfg.width % 2) != 0 || (cfg.height % 2) != 0) {
            vf += L",pad=ceil(iw/2)*2:ceil(ih/2)*2";
        }
    }

    // Optional cinema widescreen letterbox bars (e.g. 2.39 for 2.39:1 anamorphic scope).
    if (std::isfinite(cfg.letterboxAspect) && cfg.letterboxAspect >= 1.0 && cfg.letterboxAspect <= 4.0 &&
        finalW > 0 && finalH > 0) {
        const int activeH = static_cast<int>(std::lround(static_cast<double>(finalW) / cfg.letterboxAspect));
        if (activeH > 0 && activeH < finalH) {
            const int barH = (finalH - activeH) / 2;
            if (barH > 0) {
                vf += L",drawbox=x=0:y=0:w=iw:h=" + std::to_wstring(barH) + L":color=black:t=fill";
                vf += L",drawbox=x=0:y=ih-" + std::to_wstring(barH) + L":w=iw:h=" + std::to_wstring(barH) +
                      L":color=black:t=fill";
            }
        }
    }
    vf += L",setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";

    args.push_back(L"-filter_threads");
    args.push_back(L"4");
    args.push_back(L"-vf");
    args.push_back(vf);

    const int crf = std::clamp(cfg.crf > 0 ? cfg.crf : 16, 1, 51);
    args.push_back(L"-c:v");
    args.push_back(utf8ToWide(codec));

    if (codec == "hevc_nvenc" || codec == "h264_nvenc") {
        args.push_back(L"-preset");
        args.push_back(L"p4");
        args.push_back(L"-tune");
        args.push_back(L"hq");
        args.push_back(L"-rc");
        args.push_back(L"vbr");
        args.push_back(L"-cq");
        args.push_back(std::to_wstring(crf));
        if (cfg.bitrateKbps > 0) {
            const int maxRate = std::max(cfg.bitrateKbps, (cfg.bitrateKbps * 3) / 2);
            args.push_back(L"-b:v");
            args.push_back(std::to_wstring(cfg.bitrateKbps) + L"k");
            args.push_back(L"-maxrate");
            args.push_back(std::to_wstring(maxRate) + L"k");
            args.push_back(L"-bufsize");
            args.push_back(std::to_wstring(cfg.bitrateKbps * 2) + L"k");
        } else {
            args.push_back(L"-b:v");
            args.push_back(L"0");
            args.push_back(L"-maxrate");
            args.push_back(L"60000k");
            args.push_back(L"-bufsize");
            args.push_back(L"120000k");
        }
        args.push_back(L"-spatial-aq");
        args.push_back(L"1");
        args.push_back(L"-aq-strength");
        args.push_back(L"8");
        if (codec == "hevc_nvenc") {
            args.push_back(L"-tag:v");
            args.push_back(L"hvc1");
        }
    } else {
        args.push_back(L"-preset");
        args.push_back(cfg.lockstep ? L"medium" : L"fast");
        args.push_back(L"-crf");
        args.push_back(std::to_wstring(crf));
        if (cfg.bitrateKbps > 0) {
            args.push_back(L"-maxrate");
            args.push_back(std::to_wstring(cfg.bitrateKbps) + L"k");
            args.push_back(L"-bufsize");
            args.push_back(std::to_wstring(cfg.bitrateKbps * 2) + L"k");
        }
    }

    args.push_back(L"-pix_fmt");
    args.push_back(L"yuv420p");
    args.push_back(L"-colorspace");
    args.push_back(L"bt709");
    args.push_back(L"-color_primaries");
    args.push_back(L"bt709");
    args.push_back(L"-color_trc");
    args.push_back(L"bt709");
    args.push_back(L"-color_range");
    args.push_back(L"tv");
    args.push_back(L"-video_track_timescale");
    args.push_back(std::to_wstring(std::clamp(cfg.fps, 1, 240)));
    args.push_back(L"-movflags");
    args.push_back(buildMovFlags(cfg));
    args.push_back(utf8ToWide(cfg.outputPath));

    std::wstring cmd;
    for (size_t i = 0; i < args.size(); ++i) {
        if (i > 0) cmd.push_back(L' ');
        cmd += quoteArg(args[i]);
    }
    return cmd;
}

uint64_t queryFileSize(const std::string& utf8Path) {
    WIN32_FILE_ATTRIBUTE_DATA fad{};
    std::wstring wp = utf8ToWide(utf8Path);
    if (GetFileAttributesExW(wp.c_str(), GetFileExInfoStandard, &fad)) {
        return (static_cast<uint64_t>(fad.nFileSizeHigh) << 32) | static_cast<uint64_t>(fad.nFileSizeLow);
    }
    return 0;
}

} // namespace

FfmpegPipe::~FfmpegPipe() {
    if (mRunning.load(std::memory_order_acquire) || mProcess != nullptr) {
        stop(5000);
    }
}

void FfmpegPipe::appendLog(const char* data, size_t len) {
    constexpr size_t kMaxLogBytes = 16384;
    AcquireSRWLockExclusive(&mLogLock);
    mLogBuffer.append(data, len);
    if (mLogBuffer.size() > kMaxLogBytes) {
        mLogBuffer.erase(0, mLogBuffer.size() - kMaxLogBytes);
    }
    ReleaseSRWLockExclusive(&mLogLock);
}

std::string FfmpegPipe::logTail() const {
    AcquireSRWLockShared(&mLogLock);
    std::string copy = mLogBuffer;
    ReleaseSRWLockShared(&mLogLock);
    return copy;
}

std::string FfmpegPipe::activeCodec() const {
    AcquireSRWLockShared(&mLogLock);
    std::string copy = mActiveCodec;
    ReleaseSRWLockShared(&mLogLock);
    return copy;
}

DWORD WINAPI FfmpegPipe::logReaderThreadProc(LPVOID param) {
    auto* self = static_cast<FfmpegPipe*>(param);
    char buf[1024];
    DWORD readBytes = 0;
    while (true) {
        HANDLE h = nullptr;
        AcquireSRWLockShared(&self->mHandleLock);
        h = self->mLogRead;
        ReleaseSRWLockShared(&self->mHandleLock);
        if (!h) break;
        if (!ReadFile(h, buf, sizeof(buf), &readBytes, nullptr) || readBytes == 0) break;
        self->appendLog(buf, static_cast<size_t>(readBytes));
    }
    return 0;
}

void FfmpegPipe::stopLogThread() {
    HANDLE logReadToClose  = nullptr;
    HANDLE logThreadToJoin = nullptr;
    AcquireSRWLockExclusive(&mHandleLock);
    logReadToClose  = mLogRead;
    mLogRead        = nullptr;
    logThreadToJoin = mLogThread;
    mLogThread      = nullptr;
    ReleaseSRWLockExclusive(&mHandleLock);

    // Wait for log reader thread to exit BEFORE closing logReadToClose so we never race a pending ReadFile
    // against handle closure/recycling. Once FFmpeg exits, its write end closes and ReadFile hits EOF cleanly.
    bool threadExited = true;
    if (logThreadToJoin) {
        DWORD wr = WaitForSingleObject(logThreadToJoin, 500);
        if (wr != WAIT_OBJECT_0) {
            CancelSynchronousIo(logThreadToJoin);
            wr = WaitForSingleObject(logThreadToJoin, 1500);
        }
        threadExited = (wr == WAIT_OBJECT_0);
        CloseHandle(logThreadToJoin);
    }
    if (logReadToClose && threadExited) {
        CloseHandle(logReadToClose);
    }
}

void FfmpegPipe::closeProcessHandles() {
    HANDLE stdinToClose = nullptr;
    HANDLE procToClose  = nullptr;
    AcquireSRWLockExclusive(&mHandleLock);
    stdinToClose = mStdinWrite;
    mStdinWrite  = nullptr;
    procToClose  = mProcess;
    mProcess     = nullptr;
    ReleaseSRWLockExclusive(&mHandleLock);

    if (stdinToClose) CloseHandle(stdinToClose);
    if (procToClose)  CloseHandle(procToClose);
    stopLogThread();
}

void FfmpegPipe::abortForShutdown() {
    mRunning.store(false, std::memory_order_release);
    HANDLE proc = nullptr;
    AcquireSRWLockShared(&mHandleLock);
    proc = mProcess;
    ReleaseSRWLockShared(&mHandleLock);

    // Terminating FFmpeg closes its stdin read end and unblocks any in-flight WriteFile safely
    // without closing mStdinWrite underneath the encoder thread (stop() closes handles after join).
    if (proc) {
        TerminateProcess(proc, 1);
    }
}

bool FfmpegPipe::launchProcess(const std::string& codec, std::string& outError) {
    closeProcessHandles();

    AcquireSRWLockExclusive(&mLogLock);
    mLogBuffer.clear();
    mActiveCodec = codec;
    ReleaseSRWLockExclusive(&mLogLock);

    try {
        std::filesystem::path p(utf8ToWide(mConfig.outputPath));
        if (p.has_parent_path()) {
            std::filesystem::create_directories(p.parent_path());
        }
    } catch (...) {
        // Ignore; CreateProcess/FFmpeg will report invalid paths.
    }

    SECURITY_ATTRIBUTES sa{};
    sa.nLength        = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE stdinRead  = nullptr;
    HANDLE stdinWrite = nullptr;
    if (!CreatePipe(&stdinRead, &stdinWrite, &sa, 32 * 1024 * 1024)) {
        outError = "Failed to create FFmpeg stdin pipe (err=" + std::to_string(GetLastError()) + ")";
        return false;
    }
    SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0);

    HANDLE logRead  = nullptr;
    HANDLE logWrite = nullptr;
    if (!CreatePipe(&logRead, &logWrite, &sa, 65536)) {
        CloseHandle(stdinRead);
        CloseHandle(stdinWrite);
        outError = "Failed to create FFmpeg log pipe (err=" + std::to_string(GetLastError()) + ")";
        return false;
    }
    SetHandleInformation(logRead, HANDLE_FLAG_INHERIT, 0);

    // Restrict handle inheritance strictly to stdinRead + logWrite so game/MCDK handles are never leaked to FFmpeg.
    HANDLE inheritList[2] = {stdinRead, logWrite};
    SIZE_T attrListSize   = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &attrListSize);
    std::vector<uint8_t> attrBuf(attrListSize > 0 ? attrListSize : 64);
    LPPROC_THREAD_ATTRIBUTE_LIST attrList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
    bool hasAttrList = false;
    if (attrListSize > 0 && InitializeProcThreadAttributeList(attrList, 1, 0, &attrListSize)) {
        if (UpdateProcThreadAttribute(
                attrList,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inheritList,
                sizeof(inheritList),
                nullptr,
                nullptr
            )) {
            hasAttrList = true;
        } else {
            DeleteProcThreadAttributeList(attrList);
        }
    }

    STARTUPINFOEXW siEx{};
    siEx.StartupInfo.cb          = hasAttrList ? sizeof(STARTUPINFOEXW) : sizeof(STARTUPINFOW);
    siEx.StartupInfo.dwFlags     = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    siEx.StartupInfo.wShowWindow = SW_HIDE;
    siEx.StartupInfo.hStdInput   = stdinRead;
    siEx.StartupInfo.hStdOutput  = logWrite;
    siEx.StartupInfo.hStdError   = logWrite;
    if (hasAttrList) {
        siEx.lpAttributeList = attrList;
    }

    PROCESS_INFORMATION pi{};
    std::wstring cmdLine = buildCommandLine(mConfig, codec);
    std::vector<wchar_t> cmdBuf(cmdLine.begin(), cmdLine.end());
    cmdBuf.push_back(L'\0');

    DWORD creationFlags = CREATE_NO_WINDOW | (hasAttrList ? EXTENDED_STARTUPINFO_PRESENT : 0);

    BOOL ok = CreateProcessW(
        nullptr,
        cmdBuf.data(),
        nullptr,
        nullptr,
        TRUE,
        creationFlags,
        nullptr,
        nullptr,
        &siEx.StartupInfo,
        &pi
    );

    if (hasAttrList) {
        DeleteProcThreadAttributeList(attrList);
    }

    CloseHandle(stdinRead);
    CloseHandle(logWrite);

    if (!ok) {
        DWORD err = GetLastError();
        CloseHandle(stdinWrite);
        CloseHandle(logRead);
        outError = "CreateProcessW(ffmpeg) failed (err=" + std::to_string(err) + ")";
        return false;
    }

    CloseHandle(pi.hThread);
    AcquireSRWLockExclusive(&mHandleLock);
    mProcess    = pi.hProcess;
    mStdinWrite = stdinWrite;
    mLogRead    = logRead;
    mLogThread  = CreateThread(nullptr, 0, &FfmpegPipe::logReaderThreadProc, this, 0, nullptr);
    ReleaseSRWLockExclusive(&mHandleLock);

    mRunning.store(true, std::memory_order_release);

    if (WaitForSingleObject(pi.hProcess, 120) == WAIT_OBJECT_0) {
        DWORD exitCode = 1;
        GetExitCodeProcess(pi.hProcess, &exitCode);
        mRunning.store(false, std::memory_order_release);
        std::string tail = logTail();
        closeProcessHandles();
        outError = "FFmpeg (" + codec + ") exited immediately (code=" + std::to_string(exitCode) + ")";
        if (!tail.empty()) outError += ": " + tail;
        return false;
    }

    return true;
}

bool FfmpegPipe::start(const FfmpegConfig& cfg, std::string& outError) {
    if (cfg.outputPath.empty()) {
        outError = "outputPath is required";
        return false;
    }
    if (cfg.width <= 0 || cfg.height <= 0) {
        outError = "Invalid capture resolution";
        return false;
    }

    mConfig = cfg;
    mConfig.codec = cfg.muxOnly ? cfg.codec : normalizeCodec(cfg.codec);
    mDidFallback = cfg.muxOnly; // mux-only never relaunches as libx264
    mFramesWritten.store(0, std::memory_order_release);

    if (launchProcess(mConfig.codec, outError)) {
        return true;
    }

    if (!cfg.muxOnly && isNvencCodec(mConfig.codec)) {
        std::string nvencErr = outError;
        mDidFallback = true;
        if (launchProcess("libx264", outError)) {
            std::string note = "[fallback from " + mConfig.codec + ": " + nvencErr + "]\n";
            appendLog(note.c_str(), note.size());
            return true;
        }
        outError = "NVENC failed (" + nvencErr + ") and libx264 fallback failed (" + outError + ")";
    }
    return false;
}

bool FfmpegPipe::writeFrame(const uint8_t* data, size_t byteSize, std::string& outError) {
    if (!mRunning.load(std::memory_order_acquire)) {
        outError = "FFmpeg pipe is not running";
        return false;
    }

    auto writeAll = [&](const uint8_t* ptr, size_t total) -> bool {
        size_t writtenTotal = 0;
        while (writtenTotal < total) {
            HANDLE h = nullptr;
            AcquireSRWLockShared(&mHandleLock);
            h = mStdinWrite;
            ReleaseSRWLockShared(&mHandleLock);
            if (!h) return false;

            DWORD chunk = static_cast<DWORD>(std::min<size_t>(total - writtenTotal, 4 * 1024 * 1024));
            DWORD written = 0;
            if (!WriteFile(h, ptr + writtenTotal, chunk, &written, nullptr) || written == 0) {
                return false;
            }
            writtenTotal += written;
        }
        return true;
    };

    if (writeAll(data, byteSize)) {
        mFramesWritten.fetch_add(1, std::memory_order_acq_rel);
        return true;
    }

    DWORD writeErr = GetLastError();
    std::string codec = activeCodec();

    if (!mDidFallback && isNvencCodec(codec) && mFramesWritten.load(std::memory_order_acquire) <= 2) {
        std::string prevLog = logTail();
        mDidFallback = true;
        mFramesWritten.store(0, std::memory_order_release);
        std::string relaunchErr;
        if (launchProcess("libx264", relaunchErr)) {
            if (writeAll(data, byteSize)) {
                mFramesWritten.fetch_add(1, std::memory_order_acq_rel);
                return true;
            }
        }
        outError = "NVENC write failed (err=" + std::to_string(writeErr) + ", " + prevLog +
                   "); libx264 fallback failed: " + relaunchErr;
        mRunning.store(false, std::memory_order_release);
        return false;
    }

    mRunning.store(false, std::memory_order_release);
    outError = "WriteFile to FFmpeg stdin failed (err=" + std::to_string(writeErr) + ")";
    std::string tail = logTail();
    if (!tail.empty()) outError += ": " + tail;
    return false;
}

bool FfmpegPipe::writePacket(const uint8_t* data, size_t byteSize, std::string& outError) {
    if (!mRunning.load(std::memory_order_acquire)) {
        outError = "FFmpeg mux pipe is not running";
        return false;
    }
    size_t writtenTotal = 0;
    while (writtenTotal < byteSize) {
        HANDLE h = nullptr;
        AcquireSRWLockShared(&mHandleLock);
        h = mStdinWrite;
        ReleaseSRWLockShared(&mHandleLock);
        if (!h) {
            outError = "FFmpeg mux stdin closed";
            mRunning.store(false, std::memory_order_release);
            return false;
        }
        DWORD chunk   = static_cast<DWORD>(std::min<size_t>(byteSize - writtenTotal, 4 * 1024 * 1024));
        DWORD written = 0;
        if (!WriteFile(h, data + writtenTotal, chunk, &written, nullptr) || written == 0) {
            const DWORD err = GetLastError();
            mRunning.store(false, std::memory_order_release);
            outError = "WriteFile to FFmpeg mux stdin failed (err=" + std::to_string(err) + ")";
            std::string tail = logTail();
            if (!tail.empty()) outError += ": " + tail;
            return false;
        }
        writtenTotal += written;
    }
    mFramesWritten.fetch_add(1, std::memory_order_acq_rel);
    return true;
}

FfmpegStopResult FfmpegPipe::stop(DWORD waitTimeoutMs) {
    FfmpegStopResult res{};
    res.outputPath    = mConfig.outputPath;
    res.codecUsed     = activeCodec();
    res.framesWritten = mFramesWritten.load(std::memory_order_acquire);

    mRunning.store(false, std::memory_order_release);

    HANDLE stdinToClose = nullptr;
    HANDLE proc         = nullptr;
    AcquireSRWLockExclusive(&mHandleLock);
    stdinToClose = mStdinWrite;
    mStdinWrite  = nullptr;
    proc         = mProcess;
    mProcess     = nullptr;
    ReleaseSRWLockExclusive(&mHandleLock);

    if (stdinToClose) {
        CloseHandle(stdinToClose);
    }

    if (proc) {
        DWORD waitRes = WaitForSingleObject(proc, waitTimeoutMs);
        if (waitRes == WAIT_OBJECT_0) {
            GetExitCodeProcess(proc, &res.exitCode);
        } else {
            TerminateProcess(proc, 1);
            WaitForSingleObject(proc, 2000);
            res.exitCode = 1;
            res.error = "FFmpeg did not finalize within timeout and was terminated";
        }
        CloseHandle(proc);
    }

    stopLogThread();
    res.ffmpegLogTail = logTail();
    res.bytes         = queryFileSize(res.outputPath);
    res.ok            = (res.exitCode == 0 && res.bytes > 0 && res.error.empty());
    if (!res.ok && res.error.empty()) {
        res.error = "FFmpeg exited with code " + std::to_string(res.exitCode);
        if (!res.ffmpegLogTail.empty()) {
            res.error += ": " + res.ffmpegLogTail;
        }
    }
    return res;
}

} // namespace nemc_cinema::hook
