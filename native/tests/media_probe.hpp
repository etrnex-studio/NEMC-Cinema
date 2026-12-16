#pragma once

// Test-only helpers: ffprobe stream/format inspection + exact pixel sampling via ffmpeg (rgb24 decode).

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <map>
#include <string>

namespace nemc_cinema::test {

struct ProbeInfo {
    std::string codec;
    int         width         = 0;
    int         height        = 0;
    std::string pixFmt;
    std::string colorSpace;
    std::string colorPrimaries;
    std::string colorTransfer;
    std::string colorRange;
    std::string frameRate;
    int64_t     frames        = 0;
    double      durationSec   = 0.0;
};

inline bool runCapture(const std::string& cmd, std::string& out) {
    out.clear();
    FILE* p = _popen(cmd.c_str(), "rb");
    if (!p) return false;
    char buf[4096];
    size_t n = 0;
    while ((n = fread(buf, 1, sizeof(buf), p)) > 0) {
        out.append(buf, n);
    }
    return _pclose(p) == 0;
}

inline bool probeVideo(const std::string& mp4, ProbeInfo& info) {
    const std::string cmd =
        "ffprobe -v error -count_frames -select_streams v:0 -show_entries "
        "stream=codec_name,width,height,pix_fmt,color_space,color_primaries,color_transfer,color_range,"
        "r_frame_rate,nb_read_frames:format=duration -of default=noprint_wrappers=1 \"" + mp4 + "\"";
    std::string out;
    if (!runCapture(cmd, out)) return false;
    std::map<std::string, std::string> kv;
    size_t pos = 0;
    while (pos < out.size()) {
        size_t nl = out.find('\n', pos);
        if (nl == std::string::npos) nl = out.size();
        std::string line = out.substr(pos, nl - pos);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        const size_t eq = line.find('=');
        if (eq != std::string::npos) kv[line.substr(0, eq)] = line.substr(eq + 1);
        pos = nl + 1;
    }
    info.codec          = kv["codec_name"];
    info.width          = std::atoi(kv["width"].c_str());
    info.height         = std::atoi(kv["height"].c_str());
    info.pixFmt         = kv["pix_fmt"];
    info.colorSpace     = kv["color_space"];
    info.colorPrimaries = kv["color_primaries"];
    info.colorTransfer  = kv["color_transfer"];
    info.colorRange     = kv["color_range"];
    info.frameRate      = kv["r_frame_rate"];
    info.frames         = std::atoll(kv["nb_read_frames"].c_str());
    info.durationSec    = std::atof(kv["duration"].c_str());
    return info.frames > 0;
}

inline std::string describe(const ProbeInfo& p) {
    char buf[512];
    snprintf(buf, sizeof(buf), "%s %dx%d %s %s/%s/%s/%s r=%s frames=%lld dur=%.6f", p.codec.c_str(), p.width,
             p.height, p.pixFmt.c_str(), p.colorSpace.c_str(), p.colorPrimaries.c_str(), p.colorTransfer.c_str(),
             p.colorRange.c_str(), p.frameRate.c_str(), static_cast<long long>(p.frames), p.durationSec);
    return buf;
}

// Asserts exact frame count, exact duration (frames / fps), all 4 BT.709 VUI tags, yuv420p and expected size.
inline bool checkVideo(const std::string& mp4, int64_t frames, int fps, int width, int height, const char* tag) {
    ProbeInfo p;
    if (!probeVideo(mp4, p)) {
        std::cerr << "[FAIL] " << tag << ": ffprobe failed for " << mp4 << "\n";
        return false;
    }
    const double expectedDur = static_cast<double>(frames) / static_cast<double>(fps);
    const bool ok = p.frames == frames && p.width == width && p.height == height && p.pixFmt == "yuv420p" &&
                    p.colorSpace == "bt709" && p.colorPrimaries == "bt709" && p.colorTransfer == "bt709" &&
                    p.colorRange == "tv" && p.frameRate == (std::to_string(fps) + "/1") &&
                    (p.durationSec > expectedDur - 0.0005 && p.durationSec < expectedDur + 0.0005);
    if (!ok) {
        std::cerr << "[FAIL] " << tag << ": ffprobe mismatch: " << describe(p) << " (expected " << frames
                  << " frames " << width << "x" << height << " @" << fps << ")\n";
        return false;
    }
    std::cout << "[PASS] " << tag << " ffprobe: " << describe(p) << "\n";
    return true;
}

// Decodes one pixel of frame `frameIdx` as full-range RGB (ffmpeg honors the BT.709 TV tags).
inline bool samplePixel(const std::string& mp4, int frameIdx, int x, int y, uint8_t rgb[3]) {
    const std::string cmd = "ffmpeg -v error -i \"" + mp4 + "\" -vf \"select=eq(n\\," + std::to_string(frameIdx) +
                            "),format=rgb24,crop=1:1:" + std::to_string(x) + ":" + std::to_string(y) +
                            "\" -frames:v 1 -f rawvideo -pix_fmt rgb24 -";
    std::string out;
    if (!runCapture(cmd, out) || out.size() < 3) return false;
    rgb[0] = static_cast<uint8_t>(out[0]);
    rgb[1] = static_cast<uint8_t>(out[1]);
    rgb[2] = static_cast<uint8_t>(out[2]);
    return true;
}

inline bool checkPixel(const std::string& mp4, int frameIdx, int x, int y, int r, int g, int b, int tol,
                       const char* tag) {
    uint8_t px[3]{};
    if (!samplePixel(mp4, frameIdx, x, y, px)) {
        std::cerr << "[FAIL] " << tag << ": could not sample pixel (" << x << "," << y << ")\n";
        return false;
    }
    const bool ok = std::abs(px[0] - r) <= tol && std::abs(px[1] - g) <= tol && std::abs(px[2] - b) <= tol;
    if (!ok) {
        std::cerr << "[FAIL] " << tag << ": pixel(" << x << "," << y << ") RGB=(" << int(px[0]) << "," << int(px[1])
                  << "," << int(px[2]) << ") expected (" << r << "," << g << "," << b << ") +/-" << tol << "\n";
        return false;
    }
    std::cout << "[PASS] " << tag << ": frame " << frameIdx << " pixel(" << x << "," << y << ") RGB=(" << int(px[0])
              << "," << int(px[1]) << "," << int(px[2]) << ")\n";
    return true;
}

} // namespace nemc_cinema::test
