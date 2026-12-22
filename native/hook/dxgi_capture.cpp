#include "dxgi_capture.hpp"
#include "fmod_capture.hpp"
#include "virtual_clock.hpp"

#include <MinHook.h>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdio>
#include <cstring>

namespace nemc_cinema::hook {

namespace {

// DXGI / D3D11 function signatures (dynamically loaded so OpenGL games never
// pull in d3d11.dll unnecessarily).
using D3D11CreateDeviceAndSwapChainFn = HRESULT(WINAPI*)(
    IDXGIAdapter*,
    D3D_DRIVER_TYPE,
    HMODULE,
    UINT,
    const D3D_FEATURE_LEVEL*,
    UINT,
    UINT,
    const DXGI_SWAP_CHAIN_DESC*,
    IDXGISwapChain**,
    ID3D11Device**,
    D3D_FEATURE_LEVEL*,
    ID3D11DeviceContext**
);

using D3D12CreateDeviceFn = HRESULT(WINAPI*)(IUnknown*, D3D_FEATURE_LEVEL, REFIID, void**);
using CreateDXGIFactory1Fn = HRESULT(WINAPI*)(REFIID, void**);

using PresentFn             = HRESULT(STDMETHODCALLTYPE*)(IDXGISwapChain*, UINT, UINT);
using Present1Fn            = HRESULT(STDMETHODCALLTYPE*)(IDXGISwapChain1*, UINT, UINT, const DXGI_PRESENT_PARAMETERS*);
using ResizeBuffersFn       = HRESULT(STDMETHODCALLTYPE*)(IDXGISwapChain*, UINT, UINT, UINT, DXGI_FORMAT, UINT);
using ResizeBuffers1Fn      = HRESULT(STDMETHODCALLTYPE*)(IDXGISwapChain3*, UINT, UINT, UINT, DXGI_FORMAT, UINT,
                                                          const UINT*, IUnknown* const*);
using ExecuteCommandListsFn = void(STDMETHODCALLTYPE*)(ID3D12CommandQueue*, UINT, ID3D12CommandList* const*);

PresentFn             gOrigPresent             = nullptr;
PresentFn             gOrigPresentAlt          = nullptr;
Present1Fn            gOrigPresent1            = nullptr;
Present1Fn            gOrigPresent1Alt         = nullptr;
ResizeBuffersFn       gOrigResizeBuffers       = nullptr;
ResizeBuffersFn       gOrigResizeBuffersAlt    = nullptr;
ResizeBuffers1Fn      gOrigResizeBuffers1      = nullptr;
ExecuteCommandListsFn gOrigExecuteCommandLists = nullptr;

std::atomic<ID3D12CommandQueue*> gLastDirectQueue{nullptr};

// OpenGL / WGL / GDI signatures & constants (zero static opengl32 link).
using SwapBuffersFn         = BOOL(WINAPI*)(HDC);
using WglGetCurrentCtxFn    = HGLRC(WINAPI*)();
using WglGetProcAddrFn      = PROC(WINAPI*)(LPCSTR);
using WglSwapIntervalExtFn  = BOOL(WINAPI*)(int);
using WglGetSwapIntervalExtFn = int(WINAPI*)();

constexpr UINT kDxgiPresentAllowTearing = 0x00000200u;

using GLenum     = unsigned int;
using GLuint     = unsigned int;
using GLint      = int;
using GLsizei    = int;
using GLbitfield = unsigned int;
using GLubyte    = unsigned char;
using GLboolean  = unsigned char;
using GLintptr   = ptrdiff_t;
using GLsizeiptr = ptrdiff_t;
using GLuint64   = uint64_t;
using GLsync     = void*;

using GlGetIntegervFn     = void(APIENTRY*)(GLenum, GLint*);
using GlReadBufferFn      = void(APIENTRY*)(GLenum);
using GlPixelStoreiFn     = void(APIENTRY*)(GLenum, GLint);
using GlReadPixelsFn      = void(APIENTRY*)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void*);
using GlGenBuffersFn      = void(APIENTRY*)(GLsizei, GLuint*);
using GlDeleteBuffersFn   = void(APIENTRY*)(GLsizei, const GLuint*);
using GlBindBufferFn      = void(APIENTRY*)(GLenum, GLuint);
using GlBufferDataFn      = void(APIENTRY*)(GLenum, GLsizeiptr, const void*, GLenum);
using GlMapBufferRangeFn  = void*(APIENTRY*)(GLenum, GLintptr, GLsizeiptr, GLbitfield);
using GlMapBufferFn       = void*(APIENTRY*)(GLenum, GLenum);
using GlUnmapBufferFn     = GLboolean(APIENTRY*)(GLenum);
using GlBindFramebufferFn = void(APIENTRY*)(GLenum, GLuint);
using GlFenceSyncFn       = GLsync(APIENTRY*)(GLenum, GLbitfield);
using GlClientWaitSyncFn  = GLenum(APIENTRY*)(GLsync, GLbitfield, GLuint64);
using GlDeleteSyncFn      = void(APIENTRY*)(GLsync);

// WGL_NV_DX_interop2 + FBO blit (OpenGL -> shared D3D11 texture for zero-copy NVENC)
using WglDxOpenDeviceFn       = HANDLE(WINAPI*)(void*);
using WglDxCloseDeviceFn      = BOOL(WINAPI*)(HANDLE);
using WglDxRegisterObjectFn   = HANDLE(WINAPI*)(HANDLE, void*, GLuint, GLenum, GLenum);
using WglDxUnregisterObjectFn = BOOL(WINAPI*)(HANDLE, HANDLE);
using WglDxLockObjectsFn      = BOOL(WINAPI*)(HANDLE, GLint, HANDLE*);
using GlGenTexturesFn         = void(APIENTRY*)(GLsizei, GLuint*);
using GlBindTextureFn         = void(APIENTRY*)(GLenum, GLuint);
using GlDeleteTexturesFn      = void(APIENTRY*)(GLsizei, const GLuint*);
using GlIsEnabledFn           = GLboolean(APIENTRY*)(GLenum);
using GlCapFn                 = void(APIENTRY*)(GLenum);
using GlGenFramebuffersFn     = void(APIENTRY*)(GLsizei, GLuint*);
using GlDeleteFramebuffersFn  = void(APIENTRY*)(GLsizei, const GLuint*);
using GlFramebufferTexture2DFn = void(APIENTRY*)(GLenum, GLenum, GLenum, GLuint, GLint);
using GlCheckFramebufferStatusFn = GLenum(APIENTRY*)(GLenum);
using GlBlitFramebufferFn     = void(APIENTRY*)(GLint, GLint, GLint, GLint, GLint, GLint, GLint, GLint, GLbitfield, GLenum);

constexpr GLenum kGL_BACK                       = 0x0405;
constexpr GLenum kGL_VIEWPORT                   = 0x0BA2;
constexpr GLenum kGL_READ_BUFFER                = 0x0C02;
constexpr GLenum kGL_PACK_ROW_LENGTH            = 0x0D02;
constexpr GLenum kGL_PACK_SKIP_ROWS             = 0x0D03;
constexpr GLenum kGL_PACK_SKIP_PIXELS           = 0x0D04;
constexpr GLenum kGL_PACK_ALIGNMENT             = 0x0D05;
constexpr GLenum kGL_UNSIGNED_BYTE              = 0x1401;
constexpr GLenum kGL_BGRA                       = 0x80E1;
constexpr GLenum kGL_PIXEL_PACK_BUFFER          = 0x88EB;
constexpr GLenum kGL_PIXEL_PACK_BUFFER_BINDING  = 0x88ED;
constexpr GLenum kGL_STREAM_READ                = 0x88E1;
constexpr GLenum kGL_READ_ONLY                  = 0x88B8;
constexpr GLenum kGL_READ_FRAMEBUFFER           = 0x8CA8;
constexpr GLenum kGL_READ_FRAMEBUFFER_BINDING   = 0x8CAA;
constexpr GLenum kGL_MAP_READ_BIT               = 0x0001;
constexpr GLenum kGL_SYNC_GPU_COMMANDS_COMPLETE = 0x9117;
constexpr GLenum kGL_SYNC_FLUSH_COMMANDS_BIT    = 0x00000001;
constexpr GLenum kGL_ALREADY_SIGNALED           = 0x911A;
constexpr GLenum kGL_CONDITION_SATISFIED        = 0x911C;
constexpr GLenum kGL_TEXTURE_2D                 = 0x0DE1;
constexpr GLenum kGL_TEXTURE_BINDING_2D         = 0x8069;
constexpr GLenum kGL_SCISSOR_TEST               = 0x0C11;
constexpr GLenum kGL_FRAMEBUFFER_SRGB           = 0x8DB9;
constexpr GLenum kGL_DRAW_FRAMEBUFFER           = 0x8CA9;
constexpr GLenum kGL_DRAW_FRAMEBUFFER_BINDING   = 0x8CA6;
constexpr GLenum kGL_COLOR_ATTACHMENT0          = 0x8CE0;
constexpr GLenum kGL_FRAMEBUFFER_COMPLETE       = 0x8CD5;
constexpr GLenum kGL_COLOR_BUFFER_BIT           = 0x00004000;
constexpr GLenum kGL_NEAREST                    = 0x2600;
constexpr GLenum kWGL_ACCESS_WRITE_DISCARD_NV   = 0x0002;

SwapBuffersFn gOrigWglSwapBuffers = nullptr;
SwapBuffersFn gOrigGdiSwapBuffers = nullptr;

struct GlProcs {
    WglGetCurrentCtxFn  wglGetCurrentContext = nullptr;
    WglGetProcAddrFn    wglGetProcAddress    = nullptr;
    GlGetIntegervFn     glGetIntegerv        = nullptr;
    GlReadBufferFn      glReadBuffer         = nullptr;
    GlPixelStoreiFn     glPixelStorei        = nullptr;
    GlReadPixelsFn      glReadPixels         = nullptr;
    GlGenBuffersFn      glGenBuffers         = nullptr;
    GlDeleteBuffersFn   glDeleteBuffers      = nullptr;
    GlBindBufferFn      glBindBuffer         = nullptr;
    GlBufferDataFn      glBufferData         = nullptr;
    GlMapBufferRangeFn  glMapBufferRange     = nullptr;
    GlMapBufferFn       glMapBuffer          = nullptr;
    GlUnmapBufferFn     glUnmapBuffer        = nullptr;
    GlBindFramebufferFn glBindFramebuffer    = nullptr;
    GlFenceSyncFn       glFenceSync          = nullptr;
    GlClientWaitSyncFn  glClientWaitSync     = nullptr;
    GlDeleteSyncFn      glDeleteSync         = nullptr;
    WglSwapIntervalExtFn    wglSwapIntervalEXT    = nullptr;
    WglGetSwapIntervalExtFn wglGetSwapIntervalEXT = nullptr;

    // Zero-copy interop (loaded lazily on first OpenGL zero-copy capture)
    bool                       interopLoaded           = false;
    WglDxOpenDeviceFn          wglDXOpenDeviceNV       = nullptr;
    WglDxCloseDeviceFn         wglDXCloseDeviceNV      = nullptr;
    WglDxRegisterObjectFn      wglDXRegisterObjectNV   = nullptr;
    WglDxUnregisterObjectFn    wglDXUnregisterObjectNV = nullptr;
    WglDxLockObjectsFn         wglDXLockObjectsNV      = nullptr;
    WglDxLockObjectsFn         wglDXUnlockObjectsNV    = nullptr;
    GlGenTexturesFn            glGenTextures           = nullptr;
    GlBindTextureFn            glBindTexture           = nullptr;
    GlDeleteTexturesFn         glDeleteTextures        = nullptr;
    GlIsEnabledFn              glIsEnabled             = nullptr;
    GlCapFn                    glEnable                = nullptr;
    GlCapFn                    glDisable               = nullptr;
    GlGenFramebuffersFn        glGenFramebuffers       = nullptr;
    GlDeleteFramebuffersFn     glDeleteFramebuffers    = nullptr;
    GlFramebufferTexture2DFn   glFramebufferTexture2D  = nullptr;
    GlCheckFramebufferStatusFn glCheckFramebufferStatus = nullptr;
    GlBlitFramebufferFn        glBlitFramebuffer       = nullptr;
};

GlProcs gGl{};

thread_local bool tlInPresent = false;
thread_local bool tlInResize  = false;
thread_local bool tlInGlSwap  = false;

// IID_ID3D12Device = {189819f1-1db6-4b57-be54-1821339b85f7}
static const GUID kIID_ID3D12Device = {
    0x189819f1, 0x1db6, 0x4b57, {0xbe, 0x54, 0x18, 0x21, 0x33, 0x9b, 0x85, 0xf7}
};

bool isSupported8BitDxgiFormat(DXGI_FORMAT fmt) {
    switch (fmt) {
    case DXGI_FORMAT_B8G8R8A8_UNORM:
    case DXGI_FORMAT_B8G8R8A8_UNORM_SRGB:
    case DXGI_FORMAT_B8G8R8A8_TYPELESS:
    case DXGI_FORMAT_B8G8R8X8_UNORM:
    case DXGI_FORMAT_B8G8R8X8_UNORM_SRGB:
    case DXGI_FORMAT_B8G8R8X8_TYPELESS:
    case DXGI_FORMAT_R8G8B8A8_UNORM:
    case DXGI_FORMAT_R8G8B8A8_UNORM_SRGB:
    case DXGI_FORMAT_R8G8B8A8_TYPELESS:
        return true;
    default:
        return false;
    }
}

bool isSupportedD3d12Format(DXGI_FORMAT fmt) {
    return isSupported8BitDxgiFormat(fmt) || fmt == DXGI_FORMAT_R10G10B10A2_UNORM;
}

DXGI_FORMAT toNonTypelessFormat(DXGI_FORMAT fmt) {
    switch (fmt) {
    case DXGI_FORMAT_B8G8R8A8_TYPELESS: return DXGI_FORMAT_B8G8R8A8_UNORM;
    case DXGI_FORMAT_B8G8R8X8_TYPELESS: return DXGI_FORMAT_B8G8R8X8_UNORM;
    case DXGI_FORMAT_R8G8B8A8_TYPELESS: return DXGI_FORMAT_R8G8B8A8_UNORM;
    default: return fmt;
    }
}

std::string pixelFormatForDxgi(DXGI_FORMAT fmt) {
    switch (fmt) {
    case DXGI_FORMAT_R8G8B8A8_UNORM:
    case DXGI_FORMAT_R8G8B8A8_UNORM_SRGB:
    case DXGI_FORMAT_R8G8B8A8_TYPELESS:
    case DXGI_FORMAT_R10G10B10A2_UNORM:
        return "rgba";
    default:
        return "bgra";
    }
}

// Copy-compatible UNORM format accepted as ID3D11VideoProcessor input (zero-copy shared textures).
DXGI_FORMAT toVpUnormFormat(DXGI_FORMAT fmt) {
    switch (fmt) {
    case DXGI_FORMAT_B8G8R8A8_UNORM:
    case DXGI_FORMAT_B8G8R8A8_UNORM_SRGB:
    case DXGI_FORMAT_B8G8R8A8_TYPELESS:
        return DXGI_FORMAT_B8G8R8A8_UNORM;
    case DXGI_FORMAT_B8G8R8X8_UNORM:
    case DXGI_FORMAT_B8G8R8X8_UNORM_SRGB:
    case DXGI_FORMAT_B8G8R8X8_TYPELESS:
        return DXGI_FORMAT_B8G8R8X8_UNORM;
    case DXGI_FORMAT_R8G8B8A8_UNORM:
    case DXGI_FORMAT_R8G8B8A8_UNORM_SRGB:
    case DXGI_FORMAT_R8G8B8A8_TYPELESS:
        return DXGI_FORMAT_R8G8B8A8_UNORM;
    case DXGI_FORMAT_R10G10B10A2_UNORM:
        return DXGI_FORMAT_R10G10B10A2_UNORM;
    default:
        return DXGI_FORMAT_UNKNOWN;
    }
}

std::string normalizeCapturePipeline(const std::string& raw) {
    if (raw == "nvenc_zerocopy" || raw == "zerocopy" || raw == "nvenc") return "nvenc_zerocopy";
    if (raw == "auto") return "auto";
    return "pipe";
}

uint64_t qpcToUs(int64_t qpcDelta) {
    const int64_t freq = VirtualClock::instance().qpcFrequency();
    if (freq <= 0 || qpcDelta <= 0) return 0;
    return static_cast<uint64_t>(qpcDelta * 1000000 / freq);
}

std::string hrHexStr(HRESULT hr) {
    char buf[16];
    snprintf(buf, sizeof(buf), "0x%08lX", static_cast<unsigned long>(hr));
    return buf;
}

// Dedicated D3D11 producer device for OpenGL WGL_NV_DX_interop2 on the encoder's adapter (never shared with NVENC).
ID3D11Device* createInteropDeviceOnLuid(const LUID& luid, std::string& outError) {
    using CreateDxgiFactory1Fn = HRESULT(WINAPI*)(REFIID, void**);
    HMODULE dxgiMod  = LoadLibraryW(L"dxgi.dll");
    HMODULE d3d11Mod = LoadLibraryW(L"d3d11.dll");
    auto createFactory = dxgiMod ? reinterpret_cast<CreateDxgiFactory1Fn>(GetProcAddress(dxgiMod, "CreateDXGIFactory1")) : nullptr;
    auto createDevice  = d3d11Mod ? reinterpret_cast<PFN_D3D11_CREATE_DEVICE>(GetProcAddress(d3d11Mod, "D3D11CreateDevice")) : nullptr;
    if (!createFactory || !createDevice) {
        outError = "dxgi.dll/d3d11.dll entry points unavailable for GL interop device";
        return nullptr;
    }
    IDXGIFactory1* factory = nullptr;
    if (FAILED(createFactory(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory))) || !factory) {
        outError = "CreateDXGIFactory1 failed for GL interop device";
        return nullptr;
    }
    IDXGIAdapter1* chosen = nullptr;
    for (UINT i = 0;; ++i) {
        IDXGIAdapter1* a = nullptr;
        if (factory->EnumAdapters1(i, &a) == DXGI_ERROR_NOT_FOUND) break;
        if (!a) continue;
        DXGI_ADAPTER_DESC1 d{};
        a->GetDesc1(&d);
        if (d.AdapterLuid.LowPart == luid.LowPart && d.AdapterLuid.HighPart == luid.HighPart) {
            chosen = a;
            break;
        }
        a->Release();
    }
    factory->Release();
    if (!chosen) {
        outError = "Encoder adapter LUID not found for GL interop device";
        return nullptr;
    }
    const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    ID3D11Device*        dev = nullptr;
    ID3D11DeviceContext* ctx = nullptr;
    D3D_FEATURE_LEVEL    got{};
    const HRESULT hr = createDevice(chosen, D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels,
                                    2, D3D11_SDK_VERSION, &dev, &got, &ctx);
    chosen->Release();
    if (FAILED(hr) || !dev) {
        outError = "D3D11CreateDevice (GL interop producer) failed (hr=" + hrHexStr(hr) + ")";
        return nullptr;
    }
    ID3D11Multithread* mt = nullptr;
    if (ctx && SUCCEEDED(ctx->QueryInterface(__uuidof(ID3D11Multithread), reinterpret_cast<void**>(&mt))) && mt) {
        mt->SetMultithreadProtected(TRUE);
        mt->Release();
    }
    if (ctx) ctx->Release();
    return dev;
}

std::string normalizePreferredBackend(const std::string& raw, bool& outValid) {
    outValid = true;
    if (raw.empty() || raw == "auto") return "auto";
    if (raw == "d3d12" || raw == "dx12") return "d3d12";
    if (raw == "d3d11" || raw == "dx11" || raw == "dxgi" || raw == "renderdragon") return "d3d11";
    if (raw == "opengl" || raw == "gl") return "opengl";
    outValid = false;
    return "auto";
}

LRESULT CALLBACK dummyWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    return DefWindowProcW(hwnd, msg, wp, lp);
}

struct ScopedCs {
    CRITICAL_SECTION* cs;
    explicit ScopedCs(CRITICAL_SECTION* c) : cs(c) { EnterCriticalSection(cs); }
    ~ScopedCs() { LeaveCriticalSection(cs); }
};

struct ScopedThreadFlag {
    bool& flag;
    bool  entered = false;
    explicit ScopedThreadFlag(bool& f) : flag(f) {
        if (!flag) {
            flag    = true;
            entered = true;
        }
    }
    ~ScopedThreadFlag() {
        if (entered) {
            flag = false;
        }
    }
};

void* loadGlExt(const char* name) {
    if (!gGl.wglGetProcAddress) return nullptr;
    void* p = reinterpret_cast<void*>(gGl.wglGetProcAddress(name));
    if (p == nullptr || p == reinterpret_cast<void*>(1) || p == reinterpret_cast<void*>(2) ||
        p == reinterpret_cast<void*>(3) || p == reinterpret_cast<void*>(-1)) {
        HMODULE glMod = GetModuleHandleW(L"opengl32.dll");
        if (glMod) {
            p = reinterpret_cast<void*>(GetProcAddress(glMod, name));
        } else {
            p = nullptr;
        }
    }
    return p;
}

} // namespace

DxgiCapture& DxgiCapture::instance() {
    static DxgiCapture sInstance;
    return sInstance;
}

void DxgiCapture::setLastError(const std::string& err) {
    AcquireSRWLockExclusive(&mMetaLock);
    mLastError = err;
    ReleaseSRWLockExclusive(&mMetaLock);
}

bool DxgiCapture::installOpenGlHooks() {
    bool hookedAny = mOpenGlHooksInstalled;

    HMODULE glMod = GetModuleHandleW(L"opengl32.dll");
    if (glMod && !mTargetWglSwapBuffers) {
        void* pWglSwap = reinterpret_cast<void*>(GetProcAddress(glMod, "wglSwapBuffers"));
        if (pWglSwap) {
            if (MH_CreateHook(pWglSwap, reinterpret_cast<LPVOID>(&DxgiCapture::hookedWglSwapBuffers),
                              reinterpret_cast<LPVOID*>(&gOrigWglSwapBuffers)) == MH_OK &&
                MH_EnableHook(pWglSwap) == MH_OK) {
                mTargetWglSwapBuffers = pWglSwap;
                hookedAny = true;
            }
        }
    }

    HMODULE gdiMod = GetModuleHandleW(L"gdi32.dll");
    if (gdiMod && !mTargetGdiSwapBuffers) {
        void* pGdiSwap = reinterpret_cast<void*>(GetProcAddress(gdiMod, "SwapBuffers"));
        if (pGdiSwap && pGdiSwap != mTargetWglSwapBuffers) {
            if (MH_CreateHook(pGdiSwap, reinterpret_cast<LPVOID>(&DxgiCapture::hookedGdiSwapBuffers),
                              reinterpret_cast<LPVOID*>(&gOrigGdiSwapBuffers)) == MH_OK &&
                MH_EnableHook(pGdiSwap) == MH_OK) {
                mTargetGdiSwapBuffers = pGdiSwap;
                hookedAny = true;
            }
        }
    }

    mOpenGlHooksInstalled = hookedAny;
    return hookedAny;
}

bool DxgiCapture::installDxgiHooks(bool allowLoadLibrary) {
    if (mDxgiHooksInstalled) return true;

    HMODULE d3d11Mod = GetModuleHandleW(L"d3d11.dll");
    bool loadedByUs = false;
    if (!d3d11Mod) {
        if (!allowLoadLibrary) {
            return false;
        }
        d3d11Mod = LoadLibraryW(L"d3d11.dll");
        loadedByUs = (d3d11Mod != nullptr);
    }
    if (!d3d11Mod) {
        return false;
    }

    auto createDeviceAndSwapChain = reinterpret_cast<D3D11CreateDeviceAndSwapChainFn>(
        GetProcAddress(d3d11Mod, "D3D11CreateDeviceAndSwapChain")
    );
    if (!createDeviceAndSwapChain) {
        if (loadedByUs) FreeLibrary(d3d11Mod);
        return false;
    }

    const wchar_t* clsName = L"NEMCCinemaDummyDxgiClass";
    WNDCLASSEXW wc{};
    wc.cbSize        = sizeof(wc);
    wc.lpfnWndProc   = dummyWndProc;
    wc.hInstance     = GetModuleHandleW(nullptr);
    wc.lpszClassName = clsName;
    RegisterClassExW(&wc);

    HWND hwnd = CreateWindowExW(
        0, clsName, L"", WS_OVERLAPPEDWINDOW,
        0, 0, 64, 64, nullptr, nullptr, wc.hInstance, nullptr
    );
    if (!hwnd) {
        UnregisterClassW(clsName, wc.hInstance);
        if (loadedByUs) FreeLibrary(d3d11Mod);
        return false;
    }

    auto probeSwapChain = [&](DXGI_SWAP_EFFECT swapEffect, UINT bufCount,
                              void*& outPres, void*& outPres1, void*& outResize) {
        DXGI_SWAP_CHAIN_DESC sd{};
        sd.BufferCount                        = bufCount;
        sd.BufferDesc.Width                   = 64;
        sd.BufferDesc.Height                  = 64;
        sd.BufferDesc.Format                  = DXGI_FORMAT_B8G8R8A8_UNORM;
        sd.BufferDesc.RefreshRate.Numerator   = 60;
        sd.BufferDesc.RefreshRate.Denominator = 1;
        sd.BufferUsage                        = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        sd.OutputWindow                       = hwnd;
        sd.SampleDesc.Count                   = 1;
        sd.SampleDesc.Quality                 = 0;
        sd.Windowed                           = TRUE;
        sd.SwapEffect                         = swapEffect;

        IDXGISwapChain*      dummySc  = nullptr;
        ID3D11Device*        dummyDev = nullptr;
        ID3D11DeviceContext* dummyCtx = nullptr;
        D3D_FEATURE_LEVEL    fl{};

        HRESULT hr = createDeviceAndSwapChain(
            nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0,
            nullptr, 0, D3D11_SDK_VERSION,
            &sd, &dummySc, &dummyDev, &fl, &dummyCtx
        );
        if (FAILED(hr)) {
            hr = createDeviceAndSwapChain(
                nullptr, D3D_DRIVER_TYPE_WARP, nullptr, 0,
                nullptr, 0, D3D11_SDK_VERSION,
                &sd, &dummySc, &dummyDev, &fl, &dummyCtx
            );
        }

        if (SUCCEEDED(hr) && dummySc) {
            void** vtbl = *reinterpret_cast<void***>(dummySc);
            outPres     = vtbl[8];
            outResize   = vtbl[13];

            IDXGISwapChain1* dummySc1 = nullptr;
            if (SUCCEEDED(dummySc->QueryInterface(__uuidof(IDXGISwapChain1), reinterpret_cast<void**>(&dummySc1))) &&
                dummySc1) {
                void** vtbl1 = *reinterpret_cast<void***>(dummySc1);
                outPres1     = vtbl1[22];
                dummySc1->Release();
            }
        }

        if (dummyCtx) dummyCtx->Release();
        if (dummyDev) dummyDev->Release();
        if (dummySc)  dummySc->Release();
    };

    void* pPresent        = nullptr;
    void* pPresent1       = nullptr;
    void* pResizeBuffers  = nullptr;
    void* pPresentFlip    = nullptr;
    void* pPresent1Flip   = nullptr;
    void* pResizeFlip     = nullptr;

    probeSwapChain(DXGI_SWAP_EFFECT_DISCARD, 1, pPresent, pPresent1, pResizeBuffers);
    probeSwapChain(DXGI_SWAP_EFFECT_FLIP_DISCARD, 2, pPresentFlip, pPresent1Flip, pResizeFlip);

    if (!pPresent && pPresentFlip) {
        pPresent       = pPresentFlip;
        pPresent1      = pPresent1Flip;
        pResizeBuffers = pResizeFlip;
        pPresentFlip   = nullptr;
        pPresent1Flip  = nullptr;
        pResizeFlip    = nullptr;
    }

    DestroyWindow(hwnd);
    UnregisterClassW(clsName, wc.hInstance);

    if (!pPresent || !pResizeBuffers) {
        if (loadedByUs) FreeLibrary(d3d11Mod);
        return false;
    }

    if (MH_CreateHook(pPresent, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresent),
                      reinterpret_cast<LPVOID*>(&gOrigPresent)) != MH_OK ||
        MH_EnableHook(pPresent) != MH_OK) {
        if (loadedByUs) FreeLibrary(d3d11Mod);
        return false;
    }
    mTargetPresent = pPresent;

    if (pPresentFlip && pPresentFlip != pPresent) {
        if (MH_CreateHook(pPresentFlip, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresentAlt),
                          reinterpret_cast<LPVOID*>(&gOrigPresentAlt)) == MH_OK &&
            MH_EnableHook(pPresentFlip) == MH_OK) {
            mTargetPresentAlt = pPresentFlip;
        }
    }

    if (MH_CreateHook(pResizeBuffers, reinterpret_cast<LPVOID>(&DxgiCapture::hookedResizeBuffers),
                      reinterpret_cast<LPVOID*>(&gOrigResizeBuffers)) == MH_OK &&
        MH_EnableHook(pResizeBuffers) == MH_OK) {
        mTargetResizeBuffers = pResizeBuffers;
    }

    if (pResizeFlip && pResizeFlip != pResizeBuffers) {
        if (MH_CreateHook(pResizeFlip, reinterpret_cast<LPVOID>(&DxgiCapture::hookedResizeBuffersAlt),
                          reinterpret_cast<LPVOID*>(&gOrigResizeBuffersAlt)) == MH_OK &&
            MH_EnableHook(pResizeFlip) == MH_OK) {
            mTargetResizeBuffersAlt = pResizeFlip;
        }
    }

    if (pPresent1 && pPresent1 != pPresent && pPresent1 != pPresentFlip) {
        if (MH_CreateHook(pPresent1, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresent1),
                          reinterpret_cast<LPVOID*>(&gOrigPresent1)) == MH_OK &&
            MH_EnableHook(pPresent1) == MH_OK) {
            mTargetPresent1 = pPresent1;
        }
    }

    if (pPresent1Flip && pPresent1Flip != pPresent1 && pPresent1Flip != pPresent && pPresent1Flip != pPresentFlip) {
        if (MH_CreateHook(pPresent1Flip, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresent1Alt),
                          reinterpret_cast<LPVOID*>(&gOrigPresent1Alt)) == MH_OK &&
            MH_EnableHook(pPresent1Flip) == MH_OK) {
            mTargetPresent1Alt = pPresent1Flip;
        }
    }

    mDxgiHooksInstalled = true;
    return true;
}

bool DxgiCapture::installD3d12Hooks(bool allowLoadLibrary) {
    if (mD3d12HooksInstalled && mDxgiHooksInstalled) return true;

    HMODULE d3d12Mod = GetModuleHandleW(L"d3d12.dll");
    bool loadedD3d12 = false;
    if (!d3d12Mod) {
        if (!allowLoadLibrary) return false;
        d3d12Mod = LoadLibraryW(L"d3d12.dll");
        loadedD3d12 = (d3d12Mod != nullptr);
    }
    if (!d3d12Mod) return false;

    HMODULE dxgiMod = GetModuleHandleW(L"dxgi.dll");
    bool loadedDxgi = false;
    if (!dxgiMod) {
        if (!allowLoadLibrary) {
            if (loadedD3d12) FreeLibrary(d3d12Mod);
            return false;
        }
        dxgiMod = LoadLibraryW(L"dxgi.dll");
        loadedDxgi = (dxgiMod != nullptr);
    }
    if (!dxgiMod) {
        if (loadedD3d12) FreeLibrary(d3d12Mod);
        return false;
    }

    auto d3d12CreateDevice = reinterpret_cast<D3D12CreateDeviceFn>(GetProcAddress(d3d12Mod, "D3D12CreateDevice"));
    auto createDxgiFactory1 = reinterpret_cast<CreateDXGIFactory1Fn>(GetProcAddress(dxgiMod, "CreateDXGIFactory1"));
    if (!d3d12CreateDevice || !createDxgiFactory1) {
        if (loadedDxgi) FreeLibrary(dxgiMod);
        if (loadedD3d12) FreeLibrary(d3d12Mod);
        return false;
    }

    ID3D12Device* dummyDev = nullptr;
    HRESULT hr = d3d12CreateDevice(nullptr, D3D_FEATURE_LEVEL_11_0, __uuidof(ID3D12Device),
                                   reinterpret_cast<void**>(&dummyDev));
    if (FAILED(hr) || !dummyDev) {
        if (loadedDxgi) FreeLibrary(dxgiMod);
        if (loadedD3d12) FreeLibrary(d3d12Mod);
        return false;
    }

    D3D12_COMMAND_QUEUE_DESC qDesc{};
    qDesc.Type  = D3D12_COMMAND_LIST_TYPE_DIRECT;
    qDesc.Flags = D3D12_COMMAND_QUEUE_FLAG_NONE;
    ID3D12CommandQueue* dummyQueue = nullptr;
    hr = dummyDev->CreateCommandQueue(&qDesc, __uuidof(ID3D12CommandQueue), reinterpret_cast<void**>(&dummyQueue));
    if (FAILED(hr) || !dummyQueue) {
        dummyDev->Release();
        if (loadedDxgi) FreeLibrary(dxgiMod);
        if (loadedD3d12) FreeLibrary(d3d12Mod);
        return false;
    }

    // Hook ID3D12CommandQueue::ExecuteCommandLists (vtable slot 10)
    void* pExecCmdLists = (*reinterpret_cast<void***>(dummyQueue))[10];
    if (!mD3d12HooksInstalled && pExecCmdLists) {
        if (MH_CreateHook(pExecCmdLists, reinterpret_cast<LPVOID>(&DxgiCapture::hookedExecuteCommandLists),
                          reinterpret_cast<LPVOID*>(&gOrigExecuteCommandLists)) == MH_OK &&
            MH_EnableHook(pExecCmdLists) == MH_OK) {
            mTargetExecuteCmdLists = pExecCmdLists;
            mD3d12HooksInstalled   = true;
        }
    }

    // Discover DXGI Flip-Model SwapChain3 vtable slots (Present=8, ResizeBuffers=13, Present1=22, ResizeBuffers1=39)
    // without loading d3d11.dll!
    const wchar_t* clsName = L"NEMCCinemaDummyDxgi12Class";
    WNDCLASSEXW wc{};
    wc.cbSize        = sizeof(wc);
    wc.lpfnWndProc   = dummyWndProc;
    wc.hInstance     = GetModuleHandleW(nullptr);
    wc.lpszClassName = clsName;
    RegisterClassExW(&wc);

    HWND hwnd = CreateWindowExW(
        0, clsName, L"", WS_OVERLAPPEDWINDOW,
        0, 0, 64, 64, nullptr, nullptr, wc.hInstance, nullptr
    );

    void* pPresent        = nullptr;
    void* pPresent1       = nullptr;
    void* pResizeBuffers  = nullptr;
    void* pResizeBuffers1 = nullptr;

    if (hwnd) {
        IDXGIFactory4* factory4 = nullptr;
        if (SUCCEEDED(createDxgiFactory1(__uuidof(IDXGIFactory4), reinterpret_cast<void**>(&factory4))) && factory4) {
            DXGI_SWAP_CHAIN_DESC1 sd{};
            sd.Width              = 64;
            sd.Height             = 64;
            sd.Format             = DXGI_FORMAT_R8G8B8A8_UNORM;
            sd.SampleDesc.Count   = 1;
            sd.BufferUsage        = DXGI_USAGE_RENDER_TARGET_OUTPUT;
            sd.BufferCount        = 2;
            sd.SwapEffect         = DXGI_SWAP_EFFECT_FLIP_DISCARD;

            IDXGISwapChain1* dummySc1 = nullptr;
            if (SUCCEEDED(factory4->CreateSwapChainForHwnd(dummyQueue, hwnd, &sd, nullptr, nullptr, &dummySc1)) &&
                dummySc1) {
                void** vtbl1   = *reinterpret_cast<void***>(dummySc1);
                pPresent       = vtbl1[8];
                pResizeBuffers = vtbl1[13];
                pPresent1      = vtbl1[22];

                IDXGISwapChain3* dummySc3 = nullptr;
                if (SUCCEEDED(dummySc1->QueryInterface(__uuidof(IDXGISwapChain3),
                                                       reinterpret_cast<void**>(&dummySc3))) &&
                    dummySc3) {
                    void** vtbl3    = *reinterpret_cast<void***>(dummySc3);
                    pResizeBuffers1 = vtbl3[39];
                    dummySc3->Release();
                }
                dummySc1->Release();
            }
            factory4->Release();
        }
        DestroyWindow(hwnd);
    }
    UnregisterClassW(clsName, wc.hInstance);

    dummyQueue->Release();
    dummyDev->Release();

    auto hookPresentIfNew = [&](void* target) {
        if (!target || target == mTargetPresent || target == mTargetPresentAlt) return;
        if (!mTargetPresent) {
            if (MH_CreateHook(target, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresent),
                              reinterpret_cast<LPVOID*>(&gOrigPresent)) == MH_OK &&
                MH_EnableHook(target) == MH_OK) {
                mTargetPresent = target;
            }
        } else if (!mTargetPresentAlt) {
            if (MH_CreateHook(target, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresentAlt),
                              reinterpret_cast<LPVOID*>(&gOrigPresentAlt)) == MH_OK &&
                MH_EnableHook(target) == MH_OK) {
                mTargetPresentAlt = target;
            }
        }
    };

    auto hookPresent1IfNew = [&](void* target) {
        if (!target || target == mTargetPresent || target == mTargetPresentAlt ||
            target == mTargetPresent1 || target == mTargetPresent1Alt) return;
        if (!mTargetPresent1) {
            if (MH_CreateHook(target, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresent1),
                              reinterpret_cast<LPVOID*>(&gOrigPresent1)) == MH_OK &&
                MH_EnableHook(target) == MH_OK) {
                mTargetPresent1 = target;
            }
        } else if (!mTargetPresent1Alt) {
            if (MH_CreateHook(target, reinterpret_cast<LPVOID>(&DxgiCapture::hookedPresent1Alt),
                              reinterpret_cast<LPVOID*>(&gOrigPresent1Alt)) == MH_OK &&
                MH_EnableHook(target) == MH_OK) {
                mTargetPresent1Alt = target;
            }
        }
    };

    auto hookResizeIfNew = [&](void* target) {
        if (!target || target == mTargetResizeBuffers || target == mTargetResizeBuffersAlt) return;
        if (!mTargetResizeBuffers) {
            if (MH_CreateHook(target, reinterpret_cast<LPVOID>(&DxgiCapture::hookedResizeBuffers),
                              reinterpret_cast<LPVOID*>(&gOrigResizeBuffers)) == MH_OK &&
                MH_EnableHook(target) == MH_OK) {
                mTargetResizeBuffers = target;
            }
        } else if (!mTargetResizeBuffersAlt) {
            if (MH_CreateHook(target, reinterpret_cast<LPVOID>(&DxgiCapture::hookedResizeBuffersAlt),
                              reinterpret_cast<LPVOID*>(&gOrigResizeBuffersAlt)) == MH_OK &&
                MH_EnableHook(target) == MH_OK) {
                mTargetResizeBuffersAlt = target;
            }
        }
    };

    hookPresentIfNew(pPresent);
    hookPresent1IfNew(pPresent1);
    hookResizeIfNew(pResizeBuffers);

    if (pResizeBuffers1 && !mTargetResizeBuffers1 &&
        pResizeBuffers1 != mTargetResizeBuffers && pResizeBuffers1 != mTargetResizeBuffersAlt) {
        if (MH_CreateHook(pResizeBuffers1, reinterpret_cast<LPVOID>(&DxgiCapture::hookedResizeBuffers1),
                          reinterpret_cast<LPVOID*>(&gOrigResizeBuffers1)) == MH_OK &&
            MH_EnableHook(pResizeBuffers1) == MH_OK) {
            mTargetResizeBuffers1 = pResizeBuffers1;
        }
    }

    if (mTargetPresent != nullptr) {
        mDxgiHooksInstalled = true;
    }

    if (!mD3d12HooksInstalled) {
        if (loadedDxgi) FreeLibrary(dxgiMod);
        if (loadedD3d12) FreeLibrary(d3d12Mod);
        return false;
    }
    return true;
}

void DxgiCapture::ensureLazyBackendHooks() {
    if (!mCsInitialized) return;
    ScopedCs hookLock(&mHookInitCs);

    std::string pref;
    {
        ScopedCs lock(&mRenderCs);
        pref = mPreferredBackend;
    }

    if (pref != "d3d11" && pref != "d3d12") {
        if (GetModuleHandleW(L"opengl32.dll") != nullptr && !mTargetWglSwapBuffers) {
            installOpenGlHooks();
        }
    }
    if (pref == "d3d12") {
        if (!mD3d12HooksInstalled || !mDxgiHooksInstalled) {
            installD3d12Hooks(true);
        }
    } else if (pref == "d3d11") {
        if (!mDxgiHooksInstalled) {
            installDxgiHooks(true);
        }
    } else if (pref == "auto") {
        // Never force-load d3d11.dll/d3d12.dll into a pure OpenGL game, but if either DLL IS loaded
        // (e.g. RenderDragon D3D12+ or D3D11 loaded lazily), immediately attach the corresponding hooks!
        if ((!mD3d12HooksInstalled || !mDxgiHooksInstalled) && GetModuleHandleW(L"d3d12.dll") != nullptr) {
            installD3d12Hooks(false);
        }
        if (!mDxgiHooksInstalled && GetModuleHandleW(L"d3d11.dll") != nullptr) {
            installDxgiHooks(false);
        }
    }
    mHooksInstalled = (mOpenGlHooksInstalled || mDxgiHooksInstalled || mD3d12HooksInstalled);
}

bool DxgiCapture::installHooks() {
    if (!mCsInitialized) {
        InitializeCriticalSection(&mControlCs);
        InitializeCriticalSection(&mHookInitCs);
        InitializeCriticalSection(&mRenderCs);
        InitializeCriticalSection(&mQueueCs);
        InitializeCriticalSection(&mD3d12WorkerCs);
        mQueueReadyEvent        = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        mQueueSpaceEvent        = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        mStepDoneEvent          = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        mFlushDoneEvent         = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        mD3d12WorkerWakeEvent   = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        mD3d12WorkerIdleEvent   = CreateEventW(nullptr, TRUE, TRUE, nullptr);
        mD3d12SlotFreeEvent     = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        mD3d12WorkerFenceEvent  = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        mCsInitialized          = true;
    }

    ScopedCs hookLock(&mHookInitCs);
    if (mHooksInstalled) return true;

    const bool hasOpenGl = (GetModuleHandleW(L"opengl32.dll") != nullptr);
    const bool hasD3d11  = (GetModuleHandleW(L"d3d11.dll") != nullptr);
    const bool hasD3d12  = (GetModuleHandleW(L"d3d12.dll") != nullptr);

    bool glOk    = installOpenGlHooks();
    bool d3d12Ok = false;
    bool dxgiOk  = false;

    if (hasD3d12) {
        d3d12Ok = installD3d12Hooks(false);
    }
    if (hasD3d11 || (!hasOpenGl && !hasD3d12)) {
        dxgiOk = installDxgiHooks(!hasOpenGl && !hasD3d12);
    }

    mHooksInstalled = (glOk || dxgiOk || d3d12Ok);
    if (!mHooksInstalled) {
        setLastError("Failed to install OpenGL, DX11, or DX12 capture hooks");
    }
    return mHooksInstalled;
}

void DxgiCapture::resolveEffectiveBackendLocked(
    std::string& outBackend,
    int& outW,
    int& outH,
    DXGI_FORMAT& outFmt,
    std::string& outPixFmt
) const {
    auto pickD3d12 = [&]() -> bool {
        if (mD3d12Observed && mD3dWidth > 0 && mD3dHeight > 0) {
            outBackend = "d3d12";
            outW       = mD3dWidth;
            outH       = mD3dHeight;
            outFmt     = mD3dFormat;
            outPixFmt  = isSupportedD3d12Format(mD3dFormat) ? pixelFormatForDxgi(mD3dFormat) : "unknown";
            return true;
        }
        return false;
    };

    auto pickD3d11 = [&]() -> bool {
        if (mD3d11Observed && mD3dWidth > 0 && mD3dHeight > 0) {
            outBackend = "d3d11";
            outW       = mD3dWidth;
            outH       = mD3dHeight;
            outFmt     = mD3dFormat;
            outPixFmt  = pixelFormatForDxgi(mD3dFormat);
            return true;
        }
        return false;
    };

    auto pickGl = [&]() -> bool {
        if (mOpenGlObserved && mGlWidth > 0 && mGlHeight > 0) {
            outBackend = "opengl";
            outW       = mGlWidth;
            outH       = mGlHeight;
            outFmt     = DXGI_FORMAT_B8G8R8A8_UNORM;
            outPixFmt  = "bgra";
            return true;
        }
        return false;
    };

    outBackend = "unknown";
    outW       = 0;
    outH       = 0;
    outFmt     = DXGI_FORMAT_UNKNOWN;
    outPixFmt  = "unknown";

    if (mPreferredBackend == "d3d12") {
        pickD3d12();
        return;
    }
    if (mPreferredBackend == "d3d11") {
        pickD3d11();
        return;
    }
    if (mPreferredBackend == "opengl") {
        pickGl();
        return;
    }

    // "auto": prefer whichever renderer most recently presented frames.
    if (mLastActiveBackend == "d3d12" && pickD3d12()) return;
    if (mLastActiveBackend == "d3d11" && pickD3d11()) return;
    if (mLastActiveBackend == "opengl" && pickGl()) return;
    if (pickD3d12()) return;
    if (pickD3d11()) return;
    pickGl();
}

void DxgiCapture::removeHooks() {
    // Always tear down any active or failed recording session (threads, FFmpeg, NVENC) before destroying sync primitives.
    stopCapture();

    auto unhook = [](void*& t) {
        if (t) {
            MH_DisableHook(t);
            MH_RemoveHook(t);
            t = nullptr;
        }
    };
    unhook(mTargetWglSwapBuffers);
    unhook(mTargetGdiSwapBuffers);
    unhook(mTargetExecuteCmdLists);
    unhook(mTargetResizeBuffers1);
    unhook(mTargetPresent1Alt);
    unhook(mTargetPresent1);
    unhook(mTargetResizeBuffersAlt);
    unhook(mTargetResizeBuffers);
    unhook(mTargetPresentAlt);
    unhook(mTargetPresent);
    mOpenGlHooksInstalled = false;
    mDxgiHooksInstalled   = false;
    mD3d12HooksInstalled  = false;
    mHooksInstalled       = false;
    gLastDirectQueue.store(nullptr, std::memory_order_release);

    if (mCsInitialized) {
        stopD3d12ReadbackThread();
        {
            ScopedCs lock(&mRenderCs);
            releaseStagingRingLocked();
            drainD3d12ReadbackLocked();
            waitD3d12IdleLocked(1000);
            releaseD3d12ReadbackRingLocked();
            // Only delete GL objects if the originating GL context is current on this thread.
            if (gGl.wglGetCurrentContext && gGl.wglGetCurrentContext() == mGlContext && mGlContext != nullptr) {
                releaseGlPboRingLocked();
            }
        }
        AcquireSRWLockExclusive(&mD3d12QueueLock);
        for (auto& pair : mD3d12Queues) {
            pair.device = nullptr;
            pair.queue  = nullptr;
        }
        ReleaseSRWLockExclusive(&mD3d12QueueLock);
        if (mD3d12WorkerFenceEvent) { CloseHandle(mD3d12WorkerFenceEvent); mD3d12WorkerFenceEvent = nullptr; }
        if (mD3d12SlotFreeEvent)    { CloseHandle(mD3d12SlotFreeEvent);    mD3d12SlotFreeEvent    = nullptr; }
        if (mD3d12WorkerIdleEvent)  { CloseHandle(mD3d12WorkerIdleEvent);  mD3d12WorkerIdleEvent  = nullptr; }
        if (mD3d12WorkerWakeEvent)  { CloseHandle(mD3d12WorkerWakeEvent);  mD3d12WorkerWakeEvent  = nullptr; }
        if (mD3d12FenceEvent)       { CloseHandle(mD3d12FenceEvent);       mD3d12FenceEvent       = nullptr; }
        if (mQueueReadyEvent)       { CloseHandle(mQueueReadyEvent);       mQueueReadyEvent       = nullptr; }
        if (mQueueSpaceEvent)       { CloseHandle(mQueueSpaceEvent);       mQueueSpaceEvent       = nullptr; }
        if (mStepDoneEvent)         { CloseHandle(mStepDoneEvent);         mStepDoneEvent         = nullptr; }
        if (mFlushDoneEvent)        { CloseHandle(mFlushDoneEvent);        mFlushDoneEvent        = nullptr; }
        DeleteCriticalSection(&mD3d12WorkerCs);
        DeleteCriticalSection(&mQueueCs);
        DeleteCriticalSection(&mRenderCs);
        DeleteCriticalSection(&mHookInitCs);
        DeleteCriticalSection(&mControlCs);
        mCsInitialized = false;
    }
}

// Shared pacing & CPU ring submission

uint64_t DxgiCapture::computeFramesToEmitLocked(bool isLockstep) {
    if (mMaxFrames > 0 && mSubmittedBudget >= mMaxFrames) {
        return 0;
    }

    uint64_t delta = 0;
    if (isLockstep) {
        delta = 1;
    } else {
        const double vNow = VirtualClock::instance().virtualTimeSec();
        if (!mRecVirtAnchored) {
            mRecVirtAnchored = true;
            mRecStartVirtSec = vNow;
            mPacedSubmits    = 1;
            delta            = 1;
        } else {
            const double vElapsed = std::max(0.0, vNow - mRecStartVirtSec);
            const uint64_t targetCount = static_cast<uint64_t>(std::floor(vElapsed * static_cast<double>(mRecFps))) + 1;
            if (targetCount <= mPacedSubmits) {
                return 0; // Render rate > target virtual FPS: skip extra frame.
            }

            delta = targetCount - mPacedSubmits;
            const uint64_t maxBurstDuplicates = std::max<uint64_t>(60, static_cast<uint64_t>(mRecFps > 0 ? mRecFps : 60) * 2);
            if (delta > maxBurstDuplicates) {
                // Up to 2s of lag recovery; resync beyond that to avoid freezing encoder on long OS pause.
                mPacedSubmits = targetCount;
                delta         = maxBurstDuplicates;
            } else {
                mPacedSubmits = targetCount;
            }
        }
    }

    if (mMaxFrames > 0) {
        const uint64_t remaining = mMaxFrames - mSubmittedBudget;
        if (delta > remaining) {
            delta = remaining;
        }
        mSubmittedBudget += delta;
    }
    return delta;
}

bool DxgiCapture::submitCpuFrame(
    const uint8_t* src,
    size_t rowPitch,
    int width,
    int height,
    uint64_t repeatCount,
    bool isLockstep,
    bool pack10BitRgb
) {
    if (!src || width <= 0 || height <= 0 || repeatCount == 0) return false;
    const size_t rowBytes = static_cast<size_t>(width) * 4;
    const size_t expectedBytes = rowBytes * static_cast<size_t>(height);
    if (expectedBytes == 0 || expectedBytes != mFrameBytes) {
        mFramesDropped.fetch_add(repeatCount, std::memory_order_relaxed);
        return false;
    }

    auto popFreeSlot = [&]() -> int {
        ScopedCs qLock(&mQueueCs);
        if (mFreeSlots.empty()) return -1;
        int idx = mFreeSlots.front();
        mFreeSlots.pop_front();
        return idx;
    };

    DWORD budgetMs = 0;
    if (isLockstep) {
        budgetMs = 1500;
    } else if (mRecZeroDrop) {
        const int fps = mRecFps > 0 ? mRecFps : 60;
        budgetMs = static_cast<DWORD>(std::max(16, (2 * 1000 + fps - 1) / fps));
    }
    const uint64_t deadline = VirtualClock::instance().realTick64() + budgetMs;

    bool submittedAny = false;
    for (uint64_t rep = 0; rep < repeatCount; ++rep) {
        if (mMaxFrames > 0 && mFramesCaptured.load(std::memory_order_acquire) >= mMaxFrames) {
            break;
        }
        const int64_t waitStart = VirtualClock::instance().realQpc();
        int cpuSlot = popFreeSlot();
        while (cpuSlot < 0 && !mStoppingEncoder.load(std::memory_order_acquire) && mFfmpeg.isRunning()) {
            const uint64_t now = VirtualClock::instance().realTick64();
            if (now >= deadline) break;
            WaitForSingleObject(mQueueSpaceEvent, static_cast<DWORD>(std::min<uint64_t>(deadline - now, 50)));
            cpuSlot = popFreeSlot();
        }
        recordEncodeWait(VirtualClock::instance().realQpc() - waitStart);
        if (cpuSlot < 0) {
            mFramesDropped.fetch_add(1, std::memory_order_relaxed);
            if (isLockstep) {
                setLastError("CPU frame queue remained full in lockstep mode (>1500ms); dropped frame");
            }
            continue;
        }

        uint8_t* dst = mCpuBuffers[static_cast<size_t>(cpuSlot)].get();
        if (pack10BitRgb) {
            for (int y = 0; y < height; ++y) {
                const uint32_t* sRow = reinterpret_cast<const uint32_t*>(src + static_cast<size_t>(y) * rowPitch);
                uint8_t* dRow = dst + static_cast<size_t>(y) * rowBytes;
                for (int x = 0; x < width; ++x) {
                    const uint32_t px = sRow[x];
                    dRow[x * 4 + 0] = static_cast<uint8_t>((px & 0x3FFu) >> 2);
                    dRow[x * 4 + 1] = static_cast<uint8_t>(((px >> 10) & 0x3FFu) >> 2);
                    dRow[x * 4 + 2] = static_cast<uint8_t>(((px >> 20) & 0x3FFu) >> 2);
                    dRow[x * 4 + 3] = 255;
                }
            }
        } else if (rowPitch == rowBytes) {
            std::memcpy(dst, src, expectedBytes);
        } else {
            for (int y = 0; y < height; ++y) {
                std::memcpy(dst + static_cast<size_t>(y) * rowBytes,
                            src + static_cast<size_t>(y) * rowPitch,
                            rowBytes);
            }
        }

        {
            ScopedCs qLock(&mQueueCs);
            mReadySlots.push_back(cpuSlot);
        }
        SetEvent(mQueueReadyEvent);
        mFramesCaptured.fetch_add(1, std::memory_order_acq_rel);
        submittedAny = true;
    }
    return submittedAny;
}

uint64_t DxgiCapture::discardPendingReadbacksLocked() {
    uint64_t lost = 0;
    for (int i = 0; i < kStagingSlots; ++i) {
        lost += mStageCopies[i];
        mStageCopies[i] = 0;
        lost += mGlPboCopies[i];
        mGlPboCopies[i] = 0;
        lost += mD3d12Slots[i].copies;
        mD3d12Slots[i].copies = 0;
    }
    if (lost > 0) {
        mFramesDropped.fetch_add(lost, std::memory_order_relaxed);
    }
    return lost;
}

// OpenGL 3-PBO ring capture implementation

bool DxgiCapture::loadOpenGlFunctionsLocked() {
    if (mGlFuncsLoaded) return true;

    HMODULE glMod = GetModuleHandleW(L"opengl32.dll");
    if (!glMod) return false;

    gGl.wglGetCurrentContext = reinterpret_cast<WglGetCurrentCtxFn>(GetProcAddress(glMod, "wglGetCurrentContext"));
    gGl.wglGetProcAddress    = reinterpret_cast<WglGetProcAddrFn>(GetProcAddress(glMod, "wglGetProcAddress"));
    gGl.glGetIntegerv        = reinterpret_cast<GlGetIntegervFn>(GetProcAddress(glMod, "glGetIntegerv"));
    gGl.glReadBuffer         = reinterpret_cast<GlReadBufferFn>(GetProcAddress(glMod, "glReadBuffer"));
    gGl.glPixelStorei        = reinterpret_cast<GlPixelStoreiFn>(GetProcAddress(glMod, "glPixelStorei"));
    gGl.glReadPixels         = reinterpret_cast<GlReadPixelsFn>(GetProcAddress(glMod, "glReadPixels"));

    if (!gGl.wglGetCurrentContext || !gGl.glGetIntegerv || !gGl.glReadBuffer ||
        !gGl.glPixelStorei || !gGl.glReadPixels) {
        return false;
    }

    gGl.glGenBuffers      = reinterpret_cast<GlGenBuffersFn>(loadGlExt("glGenBuffers"));
    gGl.glDeleteBuffers   = reinterpret_cast<GlDeleteBuffersFn>(loadGlExt("glDeleteBuffers"));
    gGl.glBindBuffer      = reinterpret_cast<GlBindBufferFn>(loadGlExt("glBindBuffer"));
    gGl.glBufferData      = reinterpret_cast<GlBufferDataFn>(loadGlExt("glBufferData"));
    gGl.glMapBufferRange  = reinterpret_cast<GlMapBufferRangeFn>(loadGlExt("glMapBufferRange"));
    gGl.glMapBuffer       = reinterpret_cast<GlMapBufferFn>(loadGlExt("glMapBuffer"));
    gGl.glUnmapBuffer     = reinterpret_cast<GlUnmapBufferFn>(loadGlExt("glUnmapBuffer"));
    gGl.glBindFramebuffer = reinterpret_cast<GlBindFramebufferFn>(loadGlExt("glBindFramebuffer"));
    gGl.glFenceSync           = reinterpret_cast<GlFenceSyncFn>(loadGlExt("glFenceSync"));
    gGl.glClientWaitSync      = reinterpret_cast<GlClientWaitSyncFn>(loadGlExt("glClientWaitSync"));
    gGl.glDeleteSync          = reinterpret_cast<GlDeleteSyncFn>(loadGlExt("glDeleteSync"));
    gGl.wglSwapIntervalEXT    = reinterpret_cast<WglSwapIntervalExtFn>(loadGlExt("wglSwapIntervalEXT"));
    gGl.wglGetSwapIntervalEXT = reinterpret_cast<WglGetSwapIntervalExtFn>(loadGlExt("wglGetSwapIntervalEXT"));

    mGlHasPbo = (gGl.glGenBuffers && gGl.glDeleteBuffers && gGl.glBindBuffer &&
                 gGl.glBufferData && (gGl.glMapBufferRange || gGl.glMapBuffer) && gGl.glUnmapBuffer);
    mGlFuncsLoaded = true;
    return true;
}

void DxgiCapture::releaseGlPboRingLocked() {
    for (int i = 0; i < kStagingSlots; ++i) {
        if (mGlPboCopies[i] > 0) {
            mFramesDropped.fetch_add(mGlPboCopies[i], std::memory_order_relaxed);
            mGlPboCopies[i] = 0;
        }
        if (mGlFences[i] && gGl.glDeleteSync) {
            gGl.glDeleteSync(mGlFences[i]);
        }
        mGlFences[i] = nullptr;
    }
    if (mGlPbos[0] != 0 && gGl.glDeleteBuffers) {
        gGl.glDeleteBuffers(kStagingSlots, mGlPbos);
    }
    for (int i = 0; i < kStagingSlots; ++i) {
        mGlPbos[i] = 0;
    }
    mGlPboW        = 0;
    mGlPboH        = 0;
    mGlPboWriteIdx = 0;
}

bool DxgiCapture::ensureGlPboRingLocked(void* glCtx, int w, int h) {
    if (!mGlHasPbo) return false;
    if (mGlPbos[0] != 0 && mGlContext == glCtx && mGlPboW == w && mGlPboH == h) {
        return true;
    }

    if (mGlContext == glCtx && mGlPbos[0] != 0) {
        releaseGlPboRingLocked();
    } else {
        // Different GL context: drop old handles without deleting across contexts.
        for (int i = 0; i < kStagingSlots; ++i) {
            if (mGlPboCopies[i] > 0) {
                mFramesDropped.fetch_add(mGlPboCopies[i], std::memory_order_relaxed);
                mGlPboCopies[i] = 0;
            }
            mGlPbos[i]   = 0;
            mGlFences[i] = nullptr;
        }
        mGlPboWriteIdx = 0;
    }

    const GLsizeiptr bytes = static_cast<GLsizeiptr>(w) * static_cast<GLsizeiptr>(h) * 4;
    gGl.glGenBuffers(kStagingSlots, mGlPbos);
    for (int i = 0; i < kStagingSlots; ++i) {
        if (mGlPbos[i] == 0) {
            releaseGlPboRingLocked();
            return false;
        }
        gGl.glBindBuffer(kGL_PIXEL_PACK_BUFFER, mGlPbos[i]);
        gGl.glBufferData(kGL_PIXEL_PACK_BUFFER, bytes, nullptr, kGL_STREAM_READ);
    }
    gGl.glBindBuffer(kGL_PIXEL_PACK_BUFFER, 0);

    mGlContext     = glCtx;
    mGlPboW        = w;
    mGlPboH        = h;
    mGlPboWriteIdx = 0;
    for (int i = 0; i < kStagingSlots; ++i) {
        mGlPboCopies[i] = 0;
    }
    return true;
}

void DxgiCapture::readGlPboSlotLocked(int slot, bool isLockstep) {
    const uint64_t copies = mGlPboCopies[slot];
    if (copies == 0) return;
    mGlPboCopies[slot] = 0;
    const int64_t rbStart = VirtualClock::instance().realQpc();

    if (mGlFences[slot] && gGl.glClientWaitSync) {
        // Pipelined 3-slot PBO ring: the slot written 2 swaps ago is usually already signaled.
        GLenum waitRes = gGl.glClientWaitSync(mGlFences[slot], 0, 0ULL);
        if (waitRes != kGL_ALREADY_SIGNALED && waitRes != kGL_CONDITION_SATISFIED) {
            const GLuint64 timeoutNs = isLockstep ? 2000000000ULL : 250000000ULL;
            waitRes = gGl.glClientWaitSync(mGlFences[slot], kGL_SYNC_FLUSH_COMMANDS_BIT, timeoutNs);
            if (waitRes != kGL_ALREADY_SIGNALED && waitRes != kGL_CONDITION_SATISFIED) {
                if (gGl.glDeleteSync) {
                    gGl.glDeleteSync(mGlFences[slot]);
                }
                mGlFences[slot] = nullptr;
                mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
                setLastError("OpenGL PBO readback fence timed out; dropped frame to avoid render stall");
                return;
            }
        }
    }
    if (mGlFences[slot] && gGl.glDeleteSync) {
        gGl.glDeleteSync(mGlFences[slot]);
    }
    mGlFences[slot] = nullptr;

    const size_t rowBytes   = static_cast<size_t>(mGlPboW) * 4;
    const size_t frameBytes = rowBytes * static_cast<size_t>(mGlPboH);
    gGl.glBindBuffer(kGL_PIXEL_PACK_BUFFER, mGlPbos[slot]);
    void* mapped = gGl.glMapBufferRange
        ? gGl.glMapBufferRange(kGL_PIXEL_PACK_BUFFER, 0, static_cast<GLsizeiptr>(frameBytes), kGL_MAP_READ_BIT)
        : gGl.glMapBuffer(kGL_PIXEL_PACK_BUFFER, kGL_READ_ONLY);
    recordReadbackWait(VirtualClock::instance().realQpc() - rbStart);
    if (mapped) {
        submitCpuFrame(static_cast<const uint8_t*>(mapped), rowBytes, mGlPboW, mGlPboH, copies, isLockstep);
        gGl.glUnmapBuffer(kGL_PIXEL_PACK_BUFFER);
    } else {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("OpenGL glMapBufferRange returned null; dropped frame");
    }
}

void DxgiCapture::drainGlPboLocked(bool isLockstep) {
    if (!mGlHasPbo || mGlPbos[0] == 0) return;
    GLint prevPbo = 0;
    gGl.glGetIntegerv(kGL_PIXEL_PACK_BUFFER_BINDING, &prevPbo);
    // Oldest first: slots written at writeIdx-3, writeIdx-2, writeIdx-1.
    for (int k = 0; k < kStagingSlots; ++k) {
        const int slot = static_cast<int>((mGlPboWriteIdx + static_cast<uint64_t>(k)) % kStagingSlots);
        readGlPboSlotLocked(slot, isLockstep);
    }
    gGl.glBindBuffer(kGL_PIXEL_PACK_BUFFER, static_cast<GLuint>(prevPbo));
}

void DxgiCapture::captureFrameOpenGlLocked(void* glCtx, int w, int h, uint64_t copiesNeeded, bool isLockstep) {
    if (w != mRecWidth || h != mRecHeight) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        if (!mResizeMismatch.exchange(true)) {
            setLastError("OpenGL framebuffer size changed during capture (" +
                         std::to_string(mRecWidth) + "x" + std::to_string(mRecHeight) + " -> " +
                         std::to_string(w) + "x" + std::to_string(h) + ")");
        }
        return;
    }
    mResizeMismatch.store(false);

    // Save all GL state we touch.
    GLint prevReadFbo        = 0;
    GLint prevPbo            = 0;
    GLint prevPackAlign      = 4;
    GLint prevPackRowLen     = 0;
    GLint prevPackSkipRows   = 0;
    GLint prevPackSkipPixels = 0;
    GLint prevReadBuf        = kGL_BACK;

    if (gGl.glBindFramebuffer) {
        gGl.glGetIntegerv(kGL_READ_FRAMEBUFFER_BINDING, &prevReadFbo);
    }
    if (mGlHasPbo) {
        gGl.glGetIntegerv(kGL_PIXEL_PACK_BUFFER_BINDING, &prevPbo);
    }
    gGl.glGetIntegerv(kGL_PACK_ALIGNMENT, &prevPackAlign);
    gGl.glGetIntegerv(kGL_PACK_ROW_LENGTH, &prevPackRowLen);
    gGl.glGetIntegerv(kGL_PACK_SKIP_ROWS, &prevPackSkipRows);
    gGl.glGetIntegerv(kGL_PACK_SKIP_PIXELS, &prevPackSkipPixels);
    gGl.glGetIntegerv(kGL_READ_BUFFER, &prevReadBuf);

    if (gGl.glBindFramebuffer) {
        gGl.glBindFramebuffer(kGL_READ_FRAMEBUFFER, 0);
    }
    gGl.glReadBuffer(kGL_BACK);
    gGl.glPixelStorei(kGL_PACK_ALIGNMENT, 1);
    gGl.glPixelStorei(kGL_PACK_ROW_LENGTH, 0);
    gGl.glPixelStorei(kGL_PACK_SKIP_ROWS, 0);
    gGl.glPixelStorei(kGL_PACK_SKIP_PIXELS, 0);

    const size_t rowBytes   = static_cast<size_t>(w) * 4;
    const size_t frameBytes = rowBytes * static_cast<size_t>(h);

    if (ensureGlPboRingLocked(glCtx, w, h)) {
        const int writeSlot = static_cast<int>(mGlPboWriteIdx % kStagingSlots);

        // Safety: never overwrite a slot whose readback has not been consumed yet.
        if (mGlPboCopies[writeSlot] > 0) {
            readGlPboSlotLocked(writeSlot, isLockstep);
        }

        // Issue non-blocking GPU -> PBO DMA readback.
        gGl.glBindBuffer(kGL_PIXEL_PACK_BUFFER, mGlPbos[writeSlot]);
        gGl.glReadPixels(0, 0, w, h, kGL_BGRA, kGL_UNSIGNED_BYTE, nullptr);

        if (gGl.glFenceSync && gGl.glDeleteSync) {
            if (mGlFences[writeSlot]) {
                gGl.glDeleteSync(mGlFences[writeSlot]);
                mGlFences[writeSlot] = nullptr;
            }
            mGlFences[writeSlot] = gGl.glFenceSync(kGL_SYNC_GPU_COMMANDS_COMPLETE, 0);
        }
        mGlPboCopies[writeSlot] = copiesNeeded;
        ++mGlPboWriteIdx;

        // Always pipeline across all 3 PBO slots (even in lockstep mode!) to avoid per-frame GPU-CPU stalls.
        // Remaining 2 in-flight frames are drained in strict order on maxFramesReached or stopCapture flush.
        const int readSlot = static_cast<int>(mGlPboWriteIdx % kStagingSlots);
        readGlPboSlotLocked(readSlot, isLockstep);

        gGl.glBindBuffer(kGL_PIXEL_PACK_BUFFER, static_cast<GLuint>(prevPbo));
    } else {
        // Fallback when PBO extension is absent (e.g., GDI generic GL 1.1).
        std::vector<uint8_t> tmp(frameBytes);
        gGl.glReadPixels(0, 0, w, h, kGL_BGRA, kGL_UNSIGNED_BYTE, tmp.data());
        submitCpuFrame(tmp.data(), rowBytes, w, h, copiesNeeded, isLockstep);
    }

    // Restore GL state cleanly.
    gGl.glPixelStorei(kGL_PACK_ALIGNMENT, prevPackAlign);
    gGl.glPixelStorei(kGL_PACK_ROW_LENGTH, prevPackRowLen);
    gGl.glPixelStorei(kGL_PACK_SKIP_ROWS, prevPackSkipRows);
    gGl.glPixelStorei(kGL_PACK_SKIP_PIXELS, prevPackSkipPixels);
    gGl.glReadBuffer(static_cast<GLenum>(prevReadBuf));
    if (gGl.glBindFramebuffer) {
        gGl.glBindFramebuffer(kGL_READ_FRAMEBUFFER, static_cast<GLuint>(prevReadFbo));
    }
}

void DxgiCapture::onOpenGlSwap(HDC hdc) {
    ScopedCs lock(&mRenderCs);

    if (!loadOpenGlFunctionsLocked()) return;
    HGLRC glCtx = gGl.wglGetCurrentContext();
    if (!glCtx) return;

    int w = 0;
    int h = 0;
    if (HWND hwnd = WindowFromDC(hdc)) {
        RECT rc{};
        if (GetClientRect(hwnd, &rc)) {
            w = rc.right - rc.left;
            h = rc.bottom - rc.top;
        }
    }
    if (w <= 0 || h <= 0) {
        GLint vp[4]{};
        gGl.glGetIntegerv(kGL_VIEWPORT, vp);
        w = vp[2];
        h = vp[3];
    }
    if (w <= 0 || h <= 0) return;

    mOpenGlObserved = true;
    mGlWidth        = w;
    mGlHeight       = h;
    if (mPreferredBackend != "d3d11" && mPreferredBackend != "d3d12") {
        mLastActiveBackend = "opengl";
    }

    const bool isLockstep = VirtualClock::instance().isFrameStepMode();
    const bool isRec      = mRecording.load(std::memory_order_acquire);
    const bool wasCappedBefore = isRec && mMaxFramesReached.load(std::memory_order_acquire);
    bool       frameEmittedThisSwap = false;

    // Disable OpenGL VSync while recording in lockstep mode so swaps run unthrottled; restore afterwards.
    if (isRec && mRecBackend == "opengl" && isLockstep) {
        if (!mGlSwapIntervalOverridden && gGl.wglSwapIntervalEXT) {
            mGlSavedSwapInterval = gGl.wglGetSwapIntervalEXT ? gGl.wglGetSwapIntervalEXT() : 1;
            if (mGlSavedSwapInterval != 0) {
                gGl.wglSwapIntervalEXT(0);
            }
            mGlSwapIntervalOverridden = true;
        }
    } else if (mGlSwapIntervalOverridden && gGl.wglSwapIntervalEXT) {
        gGl.wglSwapIntervalEXT(mGlSavedSwapInterval);
        mGlSwapIntervalOverridden = false;
    }

    if (isRec && mRecBackend == "opengl") {
        ScopedCapturePause pauseGuard;
        recordFrameGapLocked();
        const bool zc = mZeroCopyActive.load(std::memory_order_acquire);
        if (mFlushRequested.load(std::memory_order_acquire)) {
            if (zc) {
                // Stop requested: unregister WGL_NV_DX_interop2 objects on the GL thread BEFORE the encoder
                // releases its D3D11 device (zero-copy frames are already in the encoder queue).
                if (glCtx == mGlZcCtx) {
                    releaseGlInteropLocked();
                }
            } else if (glCtx == mGlContext) {
                // Stop requested: emit every in-flight PBO readback on this render thread (GL context is current).
                drainGlPboLocked(isLockstep);
            }
            mFlushRequested.store(false, std::memory_order_release);
            SetEvent(mFlushDoneEvent);
        } else if (!mMaxFramesReached.load(std::memory_order_acquire)) {
            const uint64_t copiesNeeded = computeFramesToEmitLocked(isLockstep);
            if (copiesNeeded > 0) {
                const uint64_t submittedBefore = mSubmittedBudget;
                bool handled = false;
                if (zc) {
                    if (mNvenc && mNvenc->failed()) {
                        setLastError("Zero-copy NVENC failed: " + mNvenc->lastError());
                        mRecording.store(false, std::memory_order_release);
                        handled = true;
                    } else {
                        if (!mGlZcReady && !mGlZcFailed) {
                            std::string why;
                            if (!initGlInteropLocked(why)) {
                                mGlZcFailed = true;
                                releaseGlInteropLocked();
                                fallbackToPipeLocked("OpenGL WGL_NV_DX_interop2 unavailable: " + why);
                            }
                        }
                        if (mZeroCopyActive.load(std::memory_order_acquire) && mGlZcReady) {
                            captureZeroCopyGlLocked(w, h, copiesNeeded, isLockstep);
                            handled = true;
                        }
                    }
                }
                if (!handled && mRecording.load(std::memory_order_acquire)) {
                    captureFrameOpenGlLocked(glCtx, w, h, copiesNeeded, isLockstep);
                }
                frameEmittedThisSwap = (mSubmittedBudget > submittedBefore);
                if (mMaxFrames > 0 && mSubmittedBudget >= mMaxFrames) {
                    if (!mZeroCopyActive.load(std::memory_order_acquire) && glCtx == mGlContext) {
                        drainGlPboLocked(isLockstep);
                    }
                    mMaxFramesReached.store(true, std::memory_order_release);
                }
            }
        }
    }

    // Lockstep fixed-timestep mode: advance virtual time atomically to t0 + (N+1)/fps AFTER capturing frame N,
    // only when OpenGL is the active backend (so a hybrid GL+DX process never double-steps).
    if (isLockstep && mPreferredBackend != "d3d11" && mPreferredBackend != "d3d12" &&
        (!isRec || mRecBackend == "opengl") &&
        (mPreferredBackend == "opengl" || mLastActiveBackend == "opengl")) {
        VirtualClock::instance().advanceStep(1);
        if (isRec && !wasCappedBefore && frameEmittedThisSwap) {
            FmodCapture::instance().onVideoFrameStepped(mRecFps > 0 ? static_cast<double>(mRecFps) : 60.0);
        }
        mSteppedFrames.fetch_add(1, std::memory_order_acq_rel);
        SetEvent(mStepDoneEvent);
    }
}

BOOL WINAPI DxgiCapture::hookedWglSwapBuffers(HDC hdc) {
    ScopedThreadFlag guard(tlInGlSwap);
    if (!guard.entered) {
        return gOrigWglSwapBuffers(hdc);
    }
    auto& cap = DxgiCapture::instance();
    cap.onOpenGlSwap(hdc);
    const bool timed = cap.mRecording.load(std::memory_order_acquire);
    const int64_t t0 = timed ? VirtualClock::instance().realQpc() : 0;
    const BOOL r = gOrigWglSwapBuffers(hdc);
    if (timed) cap.recordPresentDuration(VirtualClock::instance().realQpc() - t0);
    return r;
}

BOOL WINAPI DxgiCapture::hookedGdiSwapBuffers(HDC hdc) {
    ScopedThreadFlag guard(tlInGlSwap);
    if (!guard.entered) {
        return gOrigGdiSwapBuffers(hdc);
    }
    auto& cap = DxgiCapture::instance();
    cap.onOpenGlSwap(hdc);
    const bool timed = cap.mRecording.load(std::memory_order_acquire);
    const int64_t t0 = timed ? VirtualClock::instance().realQpc() : 0;
    const BOOL r = gOrigGdiSwapBuffers(hdc);
    if (timed) cap.recordPresentDuration(VirtualClock::instance().realQpc() - t0);
    return r;
}

// D3D11 3-slot staging ring capture implementation

void DxgiCapture::releaseStagingRingLocked() {
    for (int i = 0; i < kStagingSlots; ++i) {
        if (mStageCopies[i] > 0) {
            mFramesDropped.fetch_add(mStageCopies[i], std::memory_order_relaxed);
            mStageCopies[i] = 0;
        }
        if (mStaging[i]) {
            mStaging[i]->Release();
            mStaging[i] = nullptr;
        }
    }
    if (mResolveTex) {
        mResolveTex->Release();
        mResolveTex = nullptr;
    }
    mStagingW      = 0;
    mStagingH      = 0;
    mStagingFmt    = DXGI_FORMAT_UNKNOWN;
    mStageWriteIdx = 0;
}

bool DxgiCapture::ensureStagingRingLocked(ID3D11Device* dev, const D3D11_TEXTURE2D_DESC& bbDesc) {
    DXGI_FORMAT fmt = toNonTypelessFormat(bbDesc.Format);
    if (mStaging[0] &&
        mStagingW == static_cast<int>(bbDesc.Width) &&
        mStagingH == static_cast<int>(bbDesc.Height) &&
        mStagingFmt == fmt &&
        (bbDesc.SampleDesc.Count <= 1 || mResolveTex != nullptr)) {
        return true;
    }

    releaseStagingRingLocked();

    D3D11_TEXTURE2D_DESC stDesc{};
    stDesc.Width              = bbDesc.Width;
    stDesc.Height             = bbDesc.Height;
    stDesc.MipLevels          = 1;
    stDesc.ArraySize          = 1;
    stDesc.Format             = fmt;
    stDesc.SampleDesc.Count   = 1;
    stDesc.SampleDesc.Quality = 0;
    stDesc.Usage              = D3D11_USAGE_STAGING;
    stDesc.BindFlags          = 0;
    stDesc.CPUAccessFlags     = D3D11_CPU_ACCESS_READ;
    stDesc.MiscFlags          = 0;

    for (int i = 0; i < kStagingSlots; ++i) {
        HRESULT hr = dev->CreateTexture2D(&stDesc, nullptr, &mStaging[i]);
        if (FAILED(hr) || !mStaging[i]) {
            releaseStagingRingLocked();
            setLastError("Failed to create D3D11 staging texture (hr=" + std::to_string(hr) + ")");
            return false;
        }
    }

    if (bbDesc.SampleDesc.Count > 1) {
        D3D11_TEXTURE2D_DESC resDesc = stDesc;
        resDesc.Usage          = D3D11_USAGE_DEFAULT;
        resDesc.CPUAccessFlags = 0;
        HRESULT hr = dev->CreateTexture2D(&resDesc, nullptr, &mResolveTex);
        if (FAILED(hr) || !mResolveTex) {
            releaseStagingRingLocked();
            setLastError("Failed to create D3D11 MSAA resolve texture");
            return false;
        }
    }

    mStagingW      = static_cast<int>(bbDesc.Width);
    mStagingH      = static_cast<int>(bbDesc.Height);
    mStagingFmt    = fmt;
    mStageWriteIdx = 0;
    for (int i = 0; i < kStagingSlots; ++i) {
        mStageCopies[i] = 0;
    }
    return true;
}

void DxgiCapture::inspectSwapChainLocked(IDXGISwapChain* sc) {
    if (!sc) return;
    DXGI_SWAP_CHAIN_DESC scDesc{};
    if (SUCCEEDED(sc->GetDesc(&scDesc)) && scDesc.OutputWindow && IsWindow(scDesc.OutputWindow)) {
        mObservedHwnd = scDesc.OutputWindow;
    }
    ID3D11Device* d3d11Dev = nullptr;
    if (SUCCEEDED(sc->GetDevice(__uuidof(ID3D11Device), reinterpret_cast<void**>(&d3d11Dev))) && d3d11Dev) {
        ID3D11Texture2D* bb = nullptr;
        if (SUCCEEDED(sc->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&bb))) && bb) {
            D3D11_TEXTURE2D_DESC desc{};
            bb->GetDesc(&desc);
            mObservedSwapChain = sc;
            mD3d11Observed     = true;
            mD3d12Observed     = false;
            mD3dWidth          = static_cast<int>(desc.Width);
            mD3dHeight         = static_cast<int>(desc.Height);
            mD3dFormat         = desc.Format;
            mSampleCount       = desc.SampleDesc.Count;
            if (mPreferredBackend != "opengl" && mPreferredBackend != "d3d12") {
                mLastActiveBackend = "d3d11";
            }
            bb->Release();
        }
        d3d11Dev->Release();
        return;
    }

    ID3D12Device* d3d12Dev = nullptr;
    if (SUCCEEDED(sc->GetDevice(kIID_ID3D12Device, reinterpret_cast<void**>(&d3d12Dev))) && d3d12Dev) {
        mObservedSwapChain = sc;
        mD3d11Observed     = false;
        mD3d12Observed     = true;
        ID3D12Resource* bb = nullptr;
        if (SUCCEEDED(sc->GetBuffer(0, __uuidof(ID3D12Resource), reinterpret_cast<void**>(&bb))) && bb) {
            D3D12_RESOURCE_DESC desc = bb->GetDesc();
            mD3dWidth    = static_cast<int>(desc.Width);
            mD3dHeight   = static_cast<int>(desc.Height);
            mD3dFormat   = desc.Format;
            mSampleCount = desc.SampleDesc.Count;
            bb->Release();
        } else {
            DXGI_SWAP_CHAIN_DESC desc{};
            if (SUCCEEDED(sc->GetDesc(&desc))) {
                mD3dWidth  = static_cast<int>(desc.BufferDesc.Width);
                mD3dHeight = static_cast<int>(desc.BufferDesc.Height);
                mD3dFormat = desc.BufferDesc.Format;
            }
        }
        if (mPreferredBackend != "opengl" && mPreferredBackend != "d3d11") {
            mLastActiveBackend = "d3d12";
        }
        d3d12Dev->Release();
    }
}

// D3D12 3-slot pipelined readback ring implementation

void DxgiCapture::recordDirectCommandQueue(ID3D12CommandQueue* queue) {
    if (!queue) return;
    ID3D12Device* dev = nullptr;
    if (FAILED(queue->GetDevice(kIID_ID3D12Device, reinterpret_cast<void**>(&dev))) || !dev) {
        return;
    }
    // Raw pointer key only; release COM reference immediately so we never keep devices alive.
    dev->Release();

    AcquireSRWLockExclusive(&mD3d12QueueLock);
    bool updated = false;
    for (auto& pair : mD3d12Queues) {
        if (pair.device == dev) {
            pair.queue = queue;
            updated    = true;
            break;
        }
    }
    if (!updated) {
        for (auto& pair : mD3d12Queues) {
            if (pair.device == nullptr) {
                pair.device = dev;
                pair.queue  = queue;
                updated     = true;
                break;
            }
        }
        if (!updated) {
            mD3d12Queues[0].device = dev;
            mD3d12Queues[0].queue  = queue;
        }
    }
    ReleaseSRWLockExclusive(&mD3d12QueueLock);
    gLastDirectQueue.store(queue, std::memory_order_release);
}

ID3D12CommandQueue* DxgiCapture::findDirectCommandQueueForDevice(ID3D12Device* dev) const {
    if (!dev) return nullptr;
    ID3D12CommandQueue* found = nullptr;
    AcquireSRWLockShared(&mD3d12QueueLock);
    for (const auto& pair : mD3d12Queues) {
        if (pair.device == dev) {
            found = pair.queue;
            break;
        }
    }
    ReleaseSRWLockShared(&mD3d12QueueLock);
    return found;
}

void DxgiCapture::waitD3d12IdleLocked(DWORD timeoutMs) {
    if (!mD3d12Fence || mD3d12LastSubmittedFence == 0) return;
    if (mD3d12Fence->GetCompletedValue() >= mD3d12LastSubmittedFence) return;
    if (!mD3d12FenceEvent) {
        mD3d12FenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    }
    if (mD3d12FenceEvent &&
        SUCCEEDED(mD3d12Fence->SetEventOnCompletion(mD3d12LastSubmittedFence, mD3d12FenceEvent))) {
        WaitForSingleObject(mD3d12FenceEvent, timeoutMs);
    }
}

void DxgiCapture::releaseD3d12ReadbackRingLocked() {
    // CRITICAL: Drain background D3D12 readback worker & wait GPU idle BEFORE releasing any D3D12 objects!
    drainD3d12ReadbackLocked();
    waitD3d12IdleLocked(1000);

    {
        ScopedCs wLock(&mD3d12WorkerCs);
        mD3d12PendingSlots.clear();
        for (int i = 0; i < kStagingSlots; ++i) {
            mD3d12Slots[i].inReadback = false;
        }
        mD3d12WorkerActive = false;
        if (mD3d12WorkerIdleEvent) SetEvent(mD3d12WorkerIdleEvent);
    }

    for (int i = 0; i < kStagingSlots; ++i) {
        auto& slot = mD3d12Slots[i];
        if (slot.copies > 0) {
            mFramesDropped.fetch_add(slot.copies, std::memory_order_relaxed);
            slot.copies = 0;
        }
        if (slot.cmdList)  { slot.cmdList->Release();  slot.cmdList  = nullptr; }
        if (slot.alloc)    { slot.alloc->Release();    slot.alloc    = nullptr; }
        if (slot.readback) { slot.readback->Release(); slot.readback = nullptr; }
        slot.totalBytes = 0;
        slot.fenceValue = 0;
        slot.isLockstep = false;
    }
    if (mD3d12Fence) {
        mD3d12Fence->Release();
        mD3d12Fence = nullptr;
    }
    mD3d12RingDevice         = nullptr;
    mD3d12RingW              = 0;
    mD3d12RingH              = 0;
    mD3d12RingFmt            = DXGI_FORMAT_UNKNOWN;
    mD3d12WriteIdx           = 0;
    mD3d12NextFenceVal       = 1;
    mD3d12LastSubmittedFence = 0;
}

bool DxgiCapture::ensureD3d12ReadbackRingLocked(ID3D12Device* dev, const D3D12_RESOURCE_DESC& bbDesc) {
    DXGI_FORMAT fmt = toNonTypelessFormat(bbDesc.Format);
    if (mD3d12Fence && mD3d12RingDevice == dev &&
        mD3d12RingW == static_cast<int>(bbDesc.Width) &&
        mD3d12RingH == static_cast<int>(bbDesc.Height) &&
        mD3d12RingFmt == fmt &&
        mD3d12Slots[0].readback != nullptr) {
        return true;
    }

    waitD3d12IdleLocked(1000);
    releaseD3d12ReadbackRingLocked();

    if (!mD3d12FenceEvent) {
        mD3d12FenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!mD3d12FenceEvent) {
            setLastError("Failed to create D3D12 fence event");
            return false;
        }
    }

    HRESULT hr = dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, __uuidof(ID3D12Fence),
                                  reinterpret_cast<void**>(&mD3d12Fence));
    if (FAILED(hr) || !mD3d12Fence) {
        setLastError("D3D12 CreateFence failed (hr=" + std::to_string(hr) + ")");
        return false;
    }

    D3D12_RESOURCE_DESC copyDesc = bbDesc;
    copyDesc.Format = fmt;
    D3D12_PLACED_SUBRESOURCE_FOOTPRINT fp{};
    UINT   numRows      = 0;
    UINT64 rowSizeBytes = 0;
    UINT64 totalBytes   = 0;
    dev->GetCopyableFootprints(&copyDesc, 0, 1, 0, &fp, &numRows, &rowSizeBytes, &totalBytes);
    if (totalBytes == 0 || fp.Footprint.RowPitch == 0) {
        releaseD3d12ReadbackRingLocked();
        setLastError("D3D12 GetCopyableFootprints returned 0 size");
        return false;
    }

    D3D12_HEAP_PROPERTIES heapProps{};
    heapProps.Type                 = D3D12_HEAP_TYPE_READBACK;
    heapProps.CPUPageProperty      = D3D12_CPU_PAGE_PROPERTY_UNKNOWN;
    heapProps.MemoryPoolPreference = D3D12_MEMORY_POOL_UNKNOWN;
    heapProps.CreationNodeMask     = 1;
    heapProps.VisibleNodeMask      = 1;

    D3D12_RESOURCE_DESC bufDesc{};
    bufDesc.Dimension          = D3D12_RESOURCE_DIMENSION_BUFFER;
    bufDesc.Alignment          = 0;
    bufDesc.Width              = totalBytes;
    bufDesc.Height             = 1;
    bufDesc.DepthOrArraySize   = 1;
    bufDesc.MipLevels          = 1;
    bufDesc.Format             = DXGI_FORMAT_UNKNOWN;
    bufDesc.SampleDesc.Count   = 1;
    bufDesc.SampleDesc.Quality = 0;
    bufDesc.Layout             = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bufDesc.Flags              = D3D12_RESOURCE_FLAG_NONE;

    for (int i = 0; i < kStagingSlots; ++i) {
        auto& slot = mD3d12Slots[i];
        hr = dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, __uuidof(ID3D12CommandAllocator),
                                         reinterpret_cast<void**>(&slot.alloc));
        if (FAILED(hr) || !slot.alloc) {
            releaseD3d12ReadbackRingLocked();
            setLastError("D3D12 CreateCommandAllocator failed (hr=" + std::to_string(hr) + ")");
            return false;
        }
        hr = dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, slot.alloc, nullptr,
                                    __uuidof(ID3D12GraphicsCommandList),
                                    reinterpret_cast<void**>(&slot.cmdList));
        if (FAILED(hr) || !slot.cmdList) {
            releaseD3d12ReadbackRingLocked();
            setLastError("D3D12 CreateCommandList failed (hr=" + std::to_string(hr) + ")");
            return false;
        }
        slot.cmdList->Close();

        hr = dev->CreateCommittedResource(
            &heapProps, D3D12_HEAP_FLAG_NONE, &bufDesc,
            D3D12_RESOURCE_STATE_COPY_DEST, nullptr,
            __uuidof(ID3D12Resource), reinterpret_cast<void**>(&slot.readback)
        );
        if (FAILED(hr) || !slot.readback) {
            releaseD3d12ReadbackRingLocked();
            setLastError("D3D12 CreateCommittedResource(READBACK) failed (hr=" + std::to_string(hr) + ")");
            return false;
        }
        slot.footprint  = fp;
        slot.totalBytes = totalBytes;
        slot.fenceValue = 0;
        slot.copies     = 0;
    }

    mD3d12RingDevice         = dev;
    mD3d12RingW              = static_cast<int>(bbDesc.Width);
    mD3d12RingH              = static_cast<int>(bbDesc.Height);
    mD3d12RingFmt            = fmt;
    mD3d12WriteIdx           = 0;
    mD3d12NextFenceVal       = 1;
    mD3d12LastSubmittedFence = 0;
    return true;
}

DWORD WINAPI DxgiCapture::d3d12ReadbackThreadProc(LPVOID param) {
    static_cast<DxgiCapture*>(param)->d3d12ReadbackLoop();
    return 0;
}

void DxgiCapture::d3d12ReadbackLoop() {
    while (true) {
        int             slotIdx    = -1;
        ID3D12Fence*    fence      = nullptr;
        ID3D12Resource* readback   = nullptr;
        uint64_t        fenceValue = 0;
        uint64_t        copies     = 0;
        uint64_t        totalBytes = 0;
        size_t          rowPitch   = 0;
        int             width      = 0;
        int             height     = 0;
        bool            pack10Bit  = false;
        bool            isLockstep = false;

        {
            ScopedCs wLock(&mD3d12WorkerCs);
            if (!mD3d12PendingSlots.empty()) {
                slotIdx = mD3d12PendingSlots.front();
                mD3d12PendingSlots.pop_front();
                mD3d12WorkerActive = true;
                auto& slot  = mD3d12Slots[slotIdx];
                fence       = mD3d12Fence;
                readback    = slot.readback;
                fenceValue  = slot.fenceValue;
                copies      = slot.copies;
                totalBytes  = slot.totalBytes;
                rowPitch    = static_cast<size_t>(slot.footprint.Footprint.RowPitch);
                width       = mD3d12RingW;
                height      = mD3d12RingH;
                pack10Bit   = (mD3d12RingFmt == DXGI_FORMAT_R10G10B10A2_UNORM);
                isLockstep  = slot.isLockstep;
                slot.copies = 0;
            } else {
                mD3d12WorkerActive = false;
                if (mD3d12WorkerIdleEvent) SetEvent(mD3d12WorkerIdleEvent);
            }
        }

        if (slotIdx >= 0) {
            const int64_t rbStart = VirtualClock::instance().realQpc();
            bool fenceOk = false;
            if (fence && readback && copies > 0) {
                if (fence->GetCompletedValue() >= fenceValue) {
                    fenceOk = true;
                } else if (mD3d12WorkerFenceEvent &&
                           SUCCEEDED(fence->SetEventOnCompletion(fenceValue, mD3d12WorkerFenceEvent))) {
                    const DWORD waitMs = isLockstep ? 2000 : 250;
                    DWORD wr = WaitForSingleObject(mD3d12WorkerFenceEvent, waitMs);
                    fenceOk = (wr == WAIT_OBJECT_0 || fence->GetCompletedValue() >= fenceValue);
                }
            }

            if (!fenceOk) {
                if (copies > 0) {
                    mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
                    setLastError("D3D12 readback worker fence timed out; dropped frame");
                }
            } else {
                D3D12_RANGE readRange{0, static_cast<SIZE_T>(totalBytes)};
                void* mapped = nullptr;
                HRESULT hr = readback->Map(0, &readRange, &mapped);
                recordReadbackWait(VirtualClock::instance().realQpc() - rbStart);
                if (SUCCEEDED(hr) && mapped) {
                    submitCpuFrame(
                        static_cast<const uint8_t*>(mapped),
                        rowPitch,
                        width,
                        height,
                        copies,
                        isLockstep,
                        pack10Bit
                    );
                    D3D12_RANGE writtenRange{0, 0};
                    readback->Unmap(0, &writtenRange);
                } else {
                    mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
                    setLastError("D3D12 readback worker Map failed (hr=" + std::to_string(hr) + ")");
                }
            }

            {
                ScopedCs wLock(&mD3d12WorkerCs);
                mD3d12Slots[slotIdx].inReadback = false;
                mD3d12WorkerActive              = false;
                if (mD3d12PendingSlots.empty() && mD3d12WorkerIdleEvent) {
                    SetEvent(mD3d12WorkerIdleEvent);
                }
            }
            if (mD3d12SlotFreeEvent) SetEvent(mD3d12SlotFreeEvent);
            continue;
        }

        if (mStoppingD3d12Worker.load(std::memory_order_acquire)) {
            break;
        }
        WaitForSingleObject(mD3d12WorkerWakeEvent, 50);
    }
}

bool DxgiCapture::startD3d12ReadbackThread() {
    if (mD3d12WorkerThread) return true;
    mStoppingD3d12Worker.store(false, std::memory_order_release);
    {
        ScopedCs wLock(&mD3d12WorkerCs);
        mD3d12PendingSlots.clear();
        for (int i = 0; i < kStagingSlots; ++i) {
            mD3d12Slots[i].inReadback = false;
        }
        mD3d12WorkerActive = false;
        if (mD3d12WorkerIdleEvent) SetEvent(mD3d12WorkerIdleEvent);
    }
    if (mD3d12WorkerWakeEvent) ResetEvent(mD3d12WorkerWakeEvent);
    mD3d12WorkerThread = CreateThread(nullptr, 0, &DxgiCapture::d3d12ReadbackThreadProc, this, 0, nullptr);
    return mD3d12WorkerThread != nullptr;
}

bool DxgiCapture::stopD3d12ReadbackThread() {
    mStoppingD3d12Worker.store(true, std::memory_order_release);
    if (mD3d12WorkerWakeEvent) SetEvent(mD3d12WorkerWakeEvent);
    if (!mD3d12WorkerThread) return true;

    DWORD wr = WaitForSingleObject(mD3d12WorkerThread, 8000);
    const bool exited = (wr == WAIT_OBJECT_0);
    CloseHandle(mD3d12WorkerThread);
    mD3d12WorkerThread = nullptr;
    return exited;
}

void DxgiCapture::drainD3d12ReadbackLocked() {
    if (!mD3d12WorkerThread || !mD3d12WorkerIdleEvent) return;
    WaitForSingleObject(mD3d12WorkerIdleEvent, 5000);
}

void DxgiCapture::captureFrameD3D12Locked(
    IDXGISwapChain* sc,
    ID3D12Device* dev,
    ID3D12CommandQueue* queue,
    uint64_t copiesNeeded,
    bool isLockstep
) {
    if (!sc || !dev || !queue || !gOrigExecuteCommandLists) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        return;
    }

    UINT bbIdx = 0;
    IDXGISwapChain3* sc3 = nullptr;
    if (SUCCEEDED(sc->QueryInterface(__uuidof(IDXGISwapChain3), reinterpret_cast<void**>(&sc3))) && sc3) {
        bbIdx = sc3->GetCurrentBackBufferIndex();
        sc3->Release();
    }

    ID3D12Resource* backBuffer = nullptr;
    if (FAILED(sc->GetBuffer(bbIdx, __uuidof(ID3D12Resource), reinterpret_cast<void**>(&backBuffer))) || !backBuffer) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        return;
    }

    D3D12_RESOURCE_DESC bbDesc = backBuffer->GetDesc();
    mD3dWidth  = static_cast<int>(bbDesc.Width);
    mD3dHeight = static_cast<int>(bbDesc.Height);
    mD3dFormat = bbDesc.Format;

    if (static_cast<int>(bbDesc.Width) != mRecWidth || static_cast<int>(bbDesc.Height) != mRecHeight) {
        backBuffer->Release();
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        if (!mResizeMismatch.exchange(true)) {
            setLastError("D3D12 SwapChain resolution changed during capture (" +
                         std::to_string(mRecWidth) + "x" + std::to_string(mRecHeight) + " -> " +
                         std::to_string(bbDesc.Width) + "x" + std::to_string(bbDesc.Height) + ")");
        }
        return;
    }
    mResizeMismatch.store(false);

    if (!isSupportedD3d12Format(bbDesc.Format)) {
        backBuffer->Release();
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        setLastError("Unsupported D3D12 backbuffer DXGI_FORMAT=" + std::to_string(static_cast<int>(bbDesc.Format)));
        return;
    }

    if (!ensureD3d12ReadbackRingLocked(dev, bbDesc)) {
        backBuffer->Release();
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        return;
    }

    const int writeSlot = static_cast<int>(mD3d12WriteIdx % kStagingSlots);
    auto& slot = mD3d12Slots[writeSlot];

    // Non-blocking fast path: only wait if we wrapped around all 3 slots while worker is still reading this slot.
    auto isSlotBusy = [&]() -> bool {
        ScopedCs wLock(&mD3d12WorkerCs);
        return mD3d12Slots[writeSlot].inReadback;
    };
    if (isSlotBusy()) {
        const uint64_t waitBudget = isLockstep ? 2000ULL : 250ULL;
        const uint64_t deadline   = VirtualClock::instance().realTick64() + waitBudget;
        while (isSlotBusy()) {
            const uint64_t now = VirtualClock::instance().realTick64();
            if (now >= deadline) break;
            WaitForSingleObject(mD3d12SlotFreeEvent, static_cast<DWORD>(std::min<uint64_t>(deadline - now, 25)));
        }
        if (isSlotBusy()) {
            backBuffer->Release();
            mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
            setLastError("D3D12 readback worker still busy on wrapped slot; dropped frame");
            return;
        }
    }

    // Belt-and-suspenders: ensure GPU completed this slot's previous command allocator before Reset().
    if (slot.fenceValue > 0 && mD3d12Fence->GetCompletedValue() < slot.fenceValue) {
        if (mD3d12FenceEvent &&
            SUCCEEDED(mD3d12Fence->SetEventOnCompletion(slot.fenceValue, mD3d12FenceEvent))) {
            WaitForSingleObject(mD3d12FenceEvent, isLockstep ? 2000 : 250);
        }
        if (mD3d12Fence->GetCompletedValue() < slot.fenceValue) {
            backBuffer->Release();
            mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
            setLastError("D3D12 command allocator still in flight; dropped frame");
            return;
        }
    }

    if (FAILED(slot.alloc->Reset()) || FAILED(slot.cmdList->Reset(slot.alloc, nullptr))) {
        backBuffer->Release();
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        setLastError("D3D12 CommandList Reset failed");
        return;
    }

    // Barrier: PRESENT -> COPY_SOURCE
    D3D12_RESOURCE_BARRIER toCopy{};
    toCopy.Type                   = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    toCopy.Flags                  = D3D12_RESOURCE_BARRIER_FLAG_NONE;
    toCopy.Transition.pResource   = backBuffer;
    toCopy.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    toCopy.Transition.StateBefore = D3D12_RESOURCE_STATE_PRESENT;
    toCopy.Transition.StateAfter  = D3D12_RESOURCE_STATE_COPY_SOURCE;
    slot.cmdList->ResourceBarrier(1, &toCopy);

    D3D12_TEXTURE_COPY_LOCATION srcLoc{};
    srcLoc.pResource        = backBuffer;
    srcLoc.Type             = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    srcLoc.SubresourceIndex = 0;

    D3D12_TEXTURE_COPY_LOCATION dstLoc{};
    dstLoc.pResource       = slot.readback;
    dstLoc.Type            = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    dstLoc.PlacedFootprint = slot.footprint;

    slot.cmdList->CopyTextureRegion(&dstLoc, 0, 0, 0, &srcLoc, nullptr);

    // Barrier: COPY_SOURCE -> PRESENT
    D3D12_RESOURCE_BARRIER toPresent = toCopy;
    toPresent.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_SOURCE;
    toPresent.Transition.StateAfter  = D3D12_RESOURCE_STATE_PRESENT;
    slot.cmdList->ResourceBarrier(1, &toPresent);

    HRESULT hr = slot.cmdList->Close();
    backBuffer->Release(); // Never hold persistent swapchain backbuffer refs!

    if (FAILED(hr)) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        setLastError("D3D12 CommandList Close failed");
        return;
    }

    ID3D12CommandList* lists[1] = {slot.cmdList};
    gOrigExecuteCommandLists(queue, 1, lists);

    const uint64_t fv = mD3d12NextFenceVal++;
    if (FAILED(queue->Signal(mD3d12Fence, fv))) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        setLastError("D3D12 CommandQueue::Signal failed");
        return;
    }

    mD3d12LastSubmittedFence = fv;
    slot.fenceValue          = fv;
    slot.copies              = copiesNeeded;
    slot.isLockstep          = isLockstep;
    ++mD3d12WriteIdx;

    // Hand off fence wait, Map, 256B RowPitch strip / 10-bit pack, and CPU ring copy to dedicated readback thread!
    {
        ScopedCs wLock(&mD3d12WorkerCs);
        slot.inReadback = true;
        mD3d12PendingSlots.push_back(writeSlot);
        if (mD3d12WorkerIdleEvent) ResetEvent(mD3d12WorkerIdleEvent);
    }
    if (mD3d12WorkerWakeEvent) SetEvent(mD3d12WorkerWakeEvent);
}

void STDMETHODCALLTYPE DxgiCapture::hookedExecuteCommandLists(
    ID3D12CommandQueue* queue,
    UINT numCommandLists,
    ID3D12CommandList* const* ppCommandLists
) {
    if (queue && gLastDirectQueue.load(std::memory_order_relaxed) != queue) {
        D3D12_COMMAND_QUEUE_DESC desc = queue->GetDesc();
        if (desc.Type == D3D12_COMMAND_LIST_TYPE_DIRECT) {
            DxgiCapture::instance().recordDirectCommandQueue(queue);
        }
    }
    gOrigExecuteCommandLists(queue, numCommandLists, ppCommandLists);
}

void DxgiCapture::readStagingSlotLocked(ID3D11DeviceContext* ctx, int slot, bool isLockstep) {
    const uint64_t copies = mStageCopies[slot];
    if (copies == 0) return;
    mStageCopies[slot] = 0;

    // Blocking Map (waits for the GPU copy if still in flight) instead of dropping the frame.
    D3D11_MAPPED_SUBRESOURCE mapped{};
    const int64_t rbStart = VirtualClock::instance().realQpc();
    HRESULT hr = ctx->Map(mStaging[slot], 0, D3D11_MAP_READ, 0, &mapped);
    recordReadbackWait(VirtualClock::instance().realQpc() - rbStart);
    if (FAILED(hr) || !mapped.pData) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        return;
    }
    submitCpuFrame(static_cast<const uint8_t*>(mapped.pData), mapped.RowPitch, mStagingW, mStagingH,
                   copies, isLockstep);
    ctx->Unmap(mStaging[slot], 0);
}

void DxgiCapture::drainStagingLocked(ID3D11DeviceContext* ctx, bool isLockstep) {
    if (!mStaging[0]) return;
    for (int k = 0; k < kStagingSlots; ++k) {
        const int slot = static_cast<int>((mStageWriteIdx + static_cast<uint64_t>(k)) % kStagingSlots);
        readStagingSlotLocked(ctx, slot, isLockstep);
    }
}

void DxgiCapture::captureFrameD3D11Locked(
    ID3D11Device* dev,
    ID3D11DeviceContext* ctx,
    ID3D11Texture2D* backBuffer,
    const D3D11_TEXTURE2D_DESC& bbDesc,
    uint64_t copiesNeeded,
    bool isLockstep
) {
    if (static_cast<int>(bbDesc.Width) != mRecWidth || static_cast<int>(bbDesc.Height) != mRecHeight) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        if (!mResizeMismatch.exchange(true)) {
            setLastError("SwapChain resolution changed during capture (" +
                         std::to_string(mRecWidth) + "x" + std::to_string(mRecHeight) + " -> " +
                         std::to_string(bbDesc.Width) + "x" + std::to_string(bbDesc.Height) + ")");
        }
        return;
    }
    mResizeMismatch.store(false);

    if (!isSupported8BitDxgiFormat(bbDesc.Format)) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        setLastError("Unsupported backbuffer DXGI_FORMAT=" + std::to_string(static_cast<int>(bbDesc.Format)));
        return;
    }

    if (!ensureStagingRingLocked(dev, bbDesc)) {
        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
        return;
    }

    ID3D11Resource* copySrc = backBuffer;
    if (bbDesc.SampleDesc.Count > 1 && mResolveTex) {
        ctx->ResolveSubresource(mResolveTex, 0, backBuffer, 0, toNonTypelessFormat(bbDesc.Format));
        copySrc = mResolveTex;
    }

    const int writeSlot = static_cast<int>(mStageWriteIdx % kStagingSlots);
    if (mStageCopies[writeSlot] > 0) {
        readStagingSlotLocked(ctx, writeSlot, isLockstep);
    }
    ctx->CopyResource(mStaging[writeSlot], copySrc);
    mStageCopies[writeSlot] = copiesNeeded;
    ++mStageWriteIdx;

    // Always pipeline across all 3 staging slots (even in lockstep mode!) to eliminate per-frame GPU stalls.
    // Remaining 2 in-flight frames are drained in strict order on maxFramesReached or stopCapture flush.
    const int readSlot = static_cast<int>(mStageWriteIdx % kStagingSlots);
    readStagingSlotLocked(ctx, readSlot, isLockstep);
}

void DxgiCapture::onPresent(IDXGISwapChain* sc) {
    ScopedCs lock(&mRenderCs);

    if (mObservedSwapChain != sc || mD3dWidth == 0 || mD3dHeight == 0) {
        inspectSwapChainLocked(sc);
    } else if (mD3d12Observed && mPreferredBackend != "opengl" && mPreferredBackend != "d3d11") {
        mLastActiveBackend = "d3d12";
    } else if (mD3d11Observed && mPreferredBackend != "opengl" && mPreferredBackend != "d3d12") {
        mLastActiveBackend = "d3d11";
    }

    const bool isLockstep = VirtualClock::instance().isFrameStepMode();
    const bool isRec      = mRecording.load(std::memory_order_acquire);
    const bool wasCappedBefore = isRec && mMaxFramesReached.load(std::memory_order_acquire);
    bool       frameEmittedThisSwap = false;

    if (isRec && mRecBackend == "d3d11") {
        ScopedCapturePause pauseGuard;
        recordFrameGapLocked();
        const bool zc     = mZeroCopyActive.load(std::memory_order_acquire);
        const bool flush  = mFlushRequested.load(std::memory_order_acquire);
        const bool capped = mMaxFramesReached.load(std::memory_order_acquire);
        const uint64_t copiesNeeded = (flush || capped) ? 0 : computeFramesToEmitLocked(isLockstep);
        if (flush || copiesNeeded > 0) {
            ID3D11Device* dev = nullptr;
            if (SUCCEEDED(sc->GetDevice(__uuidof(ID3D11Device), reinterpret_cast<void**>(&dev))) && dev) {
                ID3D11DeviceContext* ctx = nullptr;
                dev->GetImmediateContext(&ctx);
                if (ctx && flush) {
                    if (!zc) drainStagingLocked(ctx, isLockstep);
                } else if (ctx) {
                    if (zc && mNvenc && mNvenc->failed()) {
                        setLastError("Zero-copy NVENC failed: " + mNvenc->lastError());
                        mRecording.store(false, std::memory_order_release);
                    } else {
                        ID3D11Texture2D* bb = nullptr;
                        if (SUCCEEDED(sc->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&bb))) && bb) {
                            D3D11_TEXTURE2D_DESC desc{};
                            bb->GetDesc(&desc);
                            mD3dWidth  = static_cast<int>(desc.Width);
                            mD3dHeight = static_cast<int>(desc.Height);
                            mD3dFormat = desc.Format;
                            const uint64_t submittedBefore = mSubmittedBudget;
                            if (zc) {
                                captureZeroCopyD3d11Locked(ctx, bb, desc, copiesNeeded, isLockstep);
                            } else {
                                captureFrameD3D11Locked(dev, ctx, bb, desc, copiesNeeded, isLockstep);
                            }
                            frameEmittedThisSwap = (mSubmittedBudget > submittedBefore);
                            bb->Release();
                            if (mMaxFrames > 0 && mSubmittedBudget >= mMaxFrames) {
                                if (!zc) drainStagingLocked(ctx, isLockstep);
                                mMaxFramesReached.store(true, std::memory_order_release);
                            }
                        } else {
                            mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
                        }
                    }
                }
                if (ctx) ctx->Release();
                dev->Release();
            }
        }
        if (flush) {
            mFlushRequested.store(false, std::memory_order_release);
            SetEvent(mFlushDoneEvent);
        }
    } else if (isRec && mRecBackend == "d3d12") {
        ScopedCapturePause pauseGuard;
        recordFrameGapLocked();
        const bool zc     = mZeroCopyActive.load(std::memory_order_acquire);
        const bool flush  = mFlushRequested.load(std::memory_order_acquire);
        const bool capped = mMaxFramesReached.load(std::memory_order_acquire);
        const uint64_t copiesNeeded = (flush || capped) ? 0 : computeFramesToEmitLocked(isLockstep);
        if (flush) {
            if (!zc) drainD3d12ReadbackLocked();
            mFlushRequested.store(false, std::memory_order_release);
            SetEvent(mFlushDoneEvent);
        } else if (copiesNeeded > 0) {
            if (zc && mNvenc && mNvenc->failed()) {
                setLastError("Zero-copy NVENC failed: " + mNvenc->lastError());
                mRecording.store(false, std::memory_order_release);
            } else {
                ID3D12Device* dev = nullptr;
                if (SUCCEEDED(sc->GetDevice(kIID_ID3D12Device, reinterpret_cast<void**>(&dev))) && dev) {
                    ID3D12CommandQueue* queue = findDirectCommandQueueForDevice(dev);
                    if (queue) {
                        const uint64_t submittedBefore = mSubmittedBudget;
                        if (zc) {
                            captureZeroCopyD3d12Locked(sc, queue, copiesNeeded, isLockstep);
                        } else {
                            captureFrameD3D12Locked(sc, dev, queue, copiesNeeded, isLockstep);
                        }
                        frameEmittedThisSwap = (mSubmittedBudget > submittedBefore);
                        if (mMaxFrames > 0 && mSubmittedBudget >= mMaxFrames) {
                            if (!zc) drainD3d12ReadbackLocked();
                            mMaxFramesReached.store(true, std::memory_order_release);
                        }
                    } else {
                        mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
                        setLastError("D3D12 direct command queue not yet captured via ExecuteCommandLists");
                    }
                    dev->Release();
                } else {
                    mFramesDropped.fetch_add(copiesNeeded, std::memory_order_relaxed);
                }
            }
        }
    }

    // Lockstep fixed-timestep mode: advance virtual time atomically to t0 + (N+1)/fps AFTER capturing frame N,
    // only when this DXGI backend (d3d12 or d3d11) is the active backend.
    const bool dx12Active = mD3d12Observed && mPreferredBackend != "opengl" && mPreferredBackend != "d3d11" &&
                            (!isRec || mRecBackend == "d3d12") &&
                            (mPreferredBackend == "d3d12" || mLastActiveBackend == "d3d12");
    const bool dx11Active = mD3d11Observed && mPreferredBackend != "opengl" && mPreferredBackend != "d3d12" &&
                            (!isRec || mRecBackend == "d3d11") &&
                            (mPreferredBackend == "d3d11" || mLastActiveBackend == "d3d11");
    if (isLockstep && (dx12Active || dx11Active)) {
        VirtualClock::instance().advanceStep(1);
        if (isRec && !wasCappedBefore && frameEmittedThisSwap) {
            FmodCapture::instance().onVideoFrameStepped(mRecFps > 0 ? static_cast<double>(mRecFps) : 60.0);
        }
        mSteppedFrames.fetch_add(1, std::memory_order_acq_rel);
        SetEvent(mStepDoneEvent);
    }
}

void DxgiCapture::onResizeBuffersBefore(IDXGISwapChain* sc) {
    ScopedCs lock(&mRenderCs);
    if (sc == mObservedSwapChain) {
        releaseStagingRingLocked();
        // CRITICAL for D3D12: drain background readback worker + wait for all GPU command lists
        // and release all D3D12 readback resources BEFORE original ResizeBuffers/ResizeBuffers1!
        releaseD3d12ReadbackRingLocked();
        // Zero-copy D3D12: our CopyResource commands reference the old backbuffers -> wait for GPU completion.
        if (mZcD3d12Fence && mZcFenceValue > 0 && mZcD3d12Fence->GetCompletedValue() < mZcFenceValue) {
            HANDLE ev = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (ev) {
                if (SUCCEEDED(mZcD3d12Fence->SetEventOnCompletion(mZcFenceValue, ev))) {
                    WaitForSingleObject(ev, 1000);
                }
                CloseHandle(ev);
            }
        }
    }
    mTearCacheSc = nullptr;
}

void DxgiCapture::onResizeBuffersAfter(IDXGISwapChain* sc) {
    ScopedCs lock(&mRenderCs);
    if (sc == mObservedSwapChain || mObservedSwapChain == nullptr) {
        inspectSwapChainLocked(sc);
    }
    mTearCacheSc = nullptr;
}

DxgiCapture::PresentOverride DxgiCapture::computePresentOverride(IDXGISwapChain* sc) {
    PresentOverride ov{};
    if (!mRecording.load(std::memory_order_acquire) || !VirtualClock::instance().isFrameStepMode()) {
        return ov;
    }
    ov.bypassVsync = true;
    ScopedCs lock(&mRenderCs);
    if (mTearCacheSc != sc) {
        mTearCacheSc      = sc;
        mTearCacheAllowed = false;
        IDXGISwapChain1* sc1 = nullptr;
        if (SUCCEEDED(sc->QueryInterface(__uuidof(IDXGISwapChain1), reinterpret_cast<void**>(&sc1))) && sc1) {
            DXGI_SWAP_CHAIN_DESC1 d1{};
            if (SUCCEEDED(sc1->GetDesc1(&d1))) {
                mTearCacheAllowed = (d1.Flags & DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING) != 0;
            }
            sc1->Release();
        }
    }
    if (mTearCacheAllowed) {
        // DXGI_PRESENT_ALLOW_TEARING is invalid in fullscreen-exclusive mode.
        BOOL fullscreen = FALSE;
        if (SUCCEEDED(sc->GetFullscreenState(&fullscreen, nullptr)) && !fullscreen) {
            ov.allowTearing = true;
        }
    }
    return ov;
}

namespace {

inline void applyPresentOverride(UINT& syncInterval, UINT& flags, bool bypass, bool allowTearing) {
    if (!bypass) return;
    syncInterval = 0;
    if (allowTearing) {
        flags |= kDxgiPresentAllowTearing;
    } else {
        flags &= ~kDxgiPresentAllowTearing;
    }
}

} // namespace

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedPresent(IDXGISwapChain* sc, UINT syncInterval, UINT flags) {
    ScopedThreadFlag guard(tlInPresent);
    if (!guard.entered || (flags & DXGI_PRESENT_TEST) != 0) {
        return gOrigPresent(sc, syncInterval, flags);
    }
    auto& cap = DxgiCapture::instance();
    cap.onPresent(sc);
    const PresentOverride ov = cap.computePresentOverride(sc);
    applyPresentOverride(syncInterval, flags, ov.bypassVsync, ov.allowTearing);
    const bool timed = cap.mRecording.load(std::memory_order_acquire);
    const int64_t t0 = timed ? VirtualClock::instance().realQpc() : 0;
    const HRESULT hr = gOrigPresent(sc, syncInterval, flags);
    if (timed) cap.recordPresentDuration(VirtualClock::instance().realQpc() - t0);
    return hr;
}

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedPresentAlt(IDXGISwapChain* sc, UINT syncInterval, UINT flags) {
    ScopedThreadFlag guard(tlInPresent);
    if (!guard.entered || (flags & DXGI_PRESENT_TEST) != 0) {
        return gOrigPresentAlt(sc, syncInterval, flags);
    }
    auto& cap = DxgiCapture::instance();
    cap.onPresent(sc);
    const PresentOverride ov = cap.computePresentOverride(sc);
    applyPresentOverride(syncInterval, flags, ov.bypassVsync, ov.allowTearing);
    const bool timed = cap.mRecording.load(std::memory_order_acquire);
    const int64_t t0 = timed ? VirtualClock::instance().realQpc() : 0;
    const HRESULT hr = gOrigPresentAlt(sc, syncInterval, flags);
    if (timed) cap.recordPresentDuration(VirtualClock::instance().realQpc() - t0);
    return hr;
}

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedPresent1(
    IDXGISwapChain1* sc,
    UINT syncInterval,
    UINT presentFlags,
    const DXGI_PRESENT_PARAMETERS* params
) {
    ScopedThreadFlag guard(tlInPresent);
    if (!guard.entered || (presentFlags & DXGI_PRESENT_TEST) != 0) {
        return gOrigPresent1(sc, syncInterval, presentFlags, params);
    }
    auto& cap = DxgiCapture::instance();
    cap.onPresent(sc);
    const PresentOverride ov = cap.computePresentOverride(sc);
    applyPresentOverride(syncInterval, presentFlags, ov.bypassVsync, ov.allowTearing);
    const bool timed = cap.mRecording.load(std::memory_order_acquire);
    const int64_t t0 = timed ? VirtualClock::instance().realQpc() : 0;
    const HRESULT hr = gOrigPresent1(sc, syncInterval, presentFlags, params);
    if (timed) cap.recordPresentDuration(VirtualClock::instance().realQpc() - t0);
    return hr;
}

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedPresent1Alt(
    IDXGISwapChain1* sc,
    UINT syncInterval,
    UINT presentFlags,
    const DXGI_PRESENT_PARAMETERS* params
) {
    ScopedThreadFlag guard(tlInPresent);
    if (!guard.entered || (presentFlags & DXGI_PRESENT_TEST) != 0) {
        return gOrigPresent1Alt(sc, syncInterval, presentFlags, params);
    }
    auto& cap = DxgiCapture::instance();
    cap.onPresent(sc);
    const PresentOverride ov = cap.computePresentOverride(sc);
    applyPresentOverride(syncInterval, presentFlags, ov.bypassVsync, ov.allowTearing);
    const bool timed = cap.mRecording.load(std::memory_order_acquire);
    const int64_t t0 = timed ? VirtualClock::instance().realQpc() : 0;
    const HRESULT hr = gOrigPresent1Alt(sc, syncInterval, presentFlags, params);
    if (timed) cap.recordPresentDuration(VirtualClock::instance().realQpc() - t0);
    return hr;
}

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedResizeBuffers(
    IDXGISwapChain* sc,
    UINT bufferCount,
    UINT width,
    UINT height,
    DXGI_FORMAT newFormat,
    UINT swapChainFlags
) {
    ScopedThreadFlag guard(tlInResize);
    auto& self = DxgiCapture::instance();
    if (guard.entered) self.onResizeBuffersBefore(sc);
    HRESULT hr = gOrigResizeBuffers(sc, bufferCount, width, height, newFormat, swapChainFlags);
    if (guard.entered && SUCCEEDED(hr)) {
        self.onResizeBuffersAfter(sc);
    }
    return hr;
}

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedResizeBuffersAlt(
    IDXGISwapChain* sc,
    UINT bufferCount,
    UINT width,
    UINT height,
    DXGI_FORMAT newFormat,
    UINT swapChainFlags
) {
    ScopedThreadFlag guard(tlInResize);
    auto& self = DxgiCapture::instance();
    if (guard.entered) self.onResizeBuffersBefore(sc);
    HRESULT hr = gOrigResizeBuffersAlt(sc, bufferCount, width, height, newFormat, swapChainFlags);
    if (guard.entered && SUCCEEDED(hr)) {
        self.onResizeBuffersAfter(sc);
    }
    return hr;
}

HRESULT STDMETHODCALLTYPE DxgiCapture::hookedResizeBuffers1(
    IDXGISwapChain3* sc,
    UINT bufferCount,
    UINT width,
    UINT height,
    DXGI_FORMAT format,
    UINT swapChainFlags,
    const UINT* creationNodeMask,
    IUnknown* const* presentQueue
) {
    ScopedThreadFlag guard(tlInResize);
    auto& self = DxgiCapture::instance();
    if (guard.entered) self.onResizeBuffersBefore(sc);
    HRESULT hr = gOrigResizeBuffers1(sc, bufferCount, width, height, format, swapChainFlags,
                                     creationNodeMask, presentQueue);
    if (guard.entered && SUCCEEDED(hr)) {
        self.onResizeBuffersAfter(sc);
    }
    return hr;
}

// Per-frame telemetry

void DxgiCapture::recordPresentDuration(int64_t qpcDelta) noexcept {
    mTmPresentUs.fetch_add(qpcToUs(qpcDelta), std::memory_order_relaxed);
    mTmPresentN.fetch_add(1, std::memory_order_relaxed);
}

void DxgiCapture::recordFrameGapLocked() noexcept {
    const int64_t now = VirtualClock::instance().realQpc();
    if (mTmLastSwapQpc != 0 && now > mTmLastSwapQpc) {
        mTmGapUs.fetch_add(qpcToUs(now - mTmLastSwapQpc), std::memory_order_relaxed);
        mTmGapN.fetch_add(1, std::memory_order_relaxed);
    }
    mTmLastSwapQpc = now;
}

void DxgiCapture::recordReadbackWait(int64_t qpcDelta) noexcept {
    mTmReadbackUs.fetch_add(qpcToUs(qpcDelta), std::memory_order_relaxed);
    mTmReadbackN.fetch_add(1, std::memory_order_relaxed);
}

void DxgiCapture::recordEncodeWait(int64_t qpcDelta) noexcept {
    mTmEncodeUs.fetch_add(qpcToUs(qpcDelta), std::memory_order_relaxed);
    mTmEncodeN.fetch_add(1, std::memory_order_relaxed);
}

CaptureTelemetry DxgiCapture::telemetrySnapshot() const {
    auto avgMs = [](const std::atomic<uint64_t>& us, const std::atomic<uint64_t>& n) -> double {
        const uint64_t cnt = n.load(std::memory_order_acquire);
        if (cnt == 0) return 0.0;
        return static_cast<double>(us.load(std::memory_order_acquire)) / 1000.0 / static_cast<double>(cnt);
    };
    CaptureTelemetry t{};
    t.avgFrameGapMs     = avgMs(mTmGapUs, mTmGapN);
    t.avgPresentMs      = avgMs(mTmPresentUs, mTmPresentN);
    t.avgReadbackWaitMs = avgMs(mTmReadbackUs, mTmReadbackN);
    if (mActivePipeline == "nvenc_zerocopy") {
        t.avgEncodeWaitMs = mNvenc ? mNvenc->avgEncodeMs() : mZcFinalEncodeMs;
    } else {
        t.avgEncodeWaitMs = avgMs(mTmEncodeUs, mTmEncodeN);
    }
    return t;
}

// Zero-copy NVENC pipeline (D3D12 / D3D11 shared textures, OpenGL WGL_NV_DX_interop2)

void DxgiCapture::noteSubmittedLocked(uint64_t copies) {
    mFramesCaptured.fetch_add(copies, std::memory_order_acq_rel);
}

int DxgiCapture::acquireZeroCopySlot(bool isLockstep) {
    if (!mNvenc) return -1;
    DWORD budgetMs = 0;
    if (isLockstep) {
        budgetMs = 2000;
    } else if (mRecZeroDrop) {
        const int fps = mRecFps > 0 ? mRecFps : 60;
        budgetMs = static_cast<DWORD>(std::max(16, (2 * 1000 + fps - 1) / fps));
    }
    const int64_t t0 = VirtualClock::instance().realQpc();
    const int slot   = mNvenc->acquireSlot(budgetMs);
    recordReadbackWait(VirtualClock::instance().realQpc() - t0);
    return slot;
}

bool DxgiCapture::initZeroCopyD3d12(ID3D12Device* dev, DXGI_FORMAT fmt, int w, int h, std::string& outReason) {
    if (!dev || !mNvenc) {
        outReason = "D3D12 device unavailable for zero-copy";
        return false;
    }
    mZcD3d12Dev = dev;
    mZcD3d12Dev->AddRef();

    D3D12_HEAP_PROPERTIES hp{};
    hp.Type             = D3D12_HEAP_TYPE_DEFAULT;
    hp.CreationNodeMask = 1;
    hp.VisibleNodeMask  = 1;

    D3D12_RESOURCE_DESC rd{};
    rd.Dimension          = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    rd.Width              = static_cast<UINT64>(w);
    rd.Height             = static_cast<UINT>(h);
    rd.DepthOrArraySize   = 1;
    rd.MipLevels          = 1;
    rd.Format             = fmt;
    rd.SampleDesc.Count   = 1;
    rd.Layout             = D3D12_TEXTURE_LAYOUT_UNKNOWN;
    rd.Flags              = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;

    HANDLE texHandles[kZcSlots]{};
    HANDLE fenceHandle = nullptr;
    bool ok = true;
    for (int i = 0; i < kZcSlots && ok; ++i) {
        HRESULT hr = dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_SHARED, &rd, D3D12_RESOURCE_STATE_COMMON,
                                                  nullptr, __uuidof(ID3D12Resource),
                                                  reinterpret_cast<void**>(&mZcD3d12Tex[i]));
        if (FAILED(hr) || !mZcD3d12Tex[i]) {
            outReason = "D3D12 CreateCommittedResource(HEAP_FLAG_SHARED) failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
            break;
        }
        hr = dev->CreateSharedHandle(mZcD3d12Tex[i], nullptr, GENERIC_ALL, nullptr, &texHandles[i]);
        if (FAILED(hr) || !texHandles[i]) {
            outReason = "D3D12 CreateSharedHandle(texture) failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
            break;
        }
        hr = dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, __uuidof(ID3D12CommandAllocator),
                                         reinterpret_cast<void**>(&mZcD3d12Alloc[i]));
        if (SUCCEEDED(hr) && mZcD3d12Alloc[i]) {
            hr = dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, mZcD3d12Alloc[i], nullptr,
                                        __uuidof(ID3D12GraphicsCommandList),
                                        reinterpret_cast<void**>(&mZcD3d12Cmd[i]));
        }
        if (FAILED(hr) || !mZcD3d12Cmd[i]) {
            outReason = "D3D12 zero-copy command list creation failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
            break;
        }
        mZcD3d12Cmd[i]->Close();
    }
    if (ok) {
        HRESULT hr = dev->CreateFence(0, D3D12_FENCE_FLAG_SHARED, __uuidof(ID3D12Fence),
                                      reinterpret_cast<void**>(&mZcD3d12Fence));
        if (SUCCEEDED(hr) && mZcD3d12Fence) {
            hr = dev->CreateSharedHandle(mZcD3d12Fence, nullptr, GENERIC_ALL, nullptr, &fenceHandle);
        }
        if (FAILED(hr) || !fenceHandle) {
            outReason = "D3D12 shared fence creation failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
        }
    }
    if (ok) {
        ok = mNvenc->attachSharedInputs(texHandles, kZcSlots, fenceHandle, outReason);
    }
    for (HANDLE hnd : texHandles) {
        if (hnd) CloseHandle(hnd);
    }
    if (fenceHandle) CloseHandle(fenceHandle);
    return ok;
}

bool DxgiCapture::initZeroCopyD3d11(ID3D11Device* dev, DXGI_FORMAT fmt, int w, int h, UINT sampleCount,
                                    std::string& outReason) {
    if (!dev || !mNvenc) {
        outReason = "D3D11 device unavailable for zero-copy";
        return false;
    }
    mZcD3d11Dev = dev;
    mZcD3d11Dev->AddRef();

    ID3D11Device5* dev5 = nullptr;
    if (FAILED(dev->QueryInterface(__uuidof(ID3D11Device5), reinterpret_cast<void**>(&dev5))) || !dev5) {
        outReason = "ID3D11Device5 (shared fences) unavailable on game device";
        return false;
    }

    D3D11_TEXTURE2D_DESC td{};
    td.Width            = static_cast<UINT>(w);
    td.Height           = static_cast<UINT>(h);
    td.MipLevels        = 1;
    td.ArraySize        = 1;
    td.Format           = fmt;
    td.SampleDesc.Count = 1;
    td.Usage            = D3D11_USAGE_DEFAULT;
    td.BindFlags        = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    td.MiscFlags        = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED;

    HANDLE texHandles[kZcSlots]{};
    HANDLE fenceHandle = nullptr;
    bool ok = true;
    for (int i = 0; i < kZcSlots && ok; ++i) {
        HRESULT hr = dev->CreateTexture2D(&td, nullptr, &mZcD3d11Tex[i]);
        if (FAILED(hr) || !mZcD3d11Tex[i]) {
            outReason = "D3D11 CreateTexture2D(SHARED_NTHANDLE) failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
            break;
        }
        IDXGIResource1* res1 = nullptr;
        hr = mZcD3d11Tex[i]->QueryInterface(__uuidof(IDXGIResource1), reinterpret_cast<void**>(&res1));
        if (SUCCEEDED(hr) && res1) {
            hr = res1->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr,
                                          &texHandles[i]);
            res1->Release();
        }
        if (FAILED(hr) || !texHandles[i]) {
            outReason = "D3D11 CreateSharedHandle(texture) failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
        }
    }
    if (ok) {
        HRESULT hr = dev5->CreateFence(0, D3D11_FENCE_FLAG_SHARED, __uuidof(ID3D11Fence),
                                       reinterpret_cast<void**>(&mZcD3d11Fence));
        if (SUCCEEDED(hr) && mZcD3d11Fence) {
            hr = mZcD3d11Fence->CreateSharedHandle(nullptr, GENERIC_ALL, nullptr, &fenceHandle);
        }
        if (FAILED(hr) || !fenceHandle) {
            outReason = "D3D11 shared fence creation failed (hr=" + hrHexStr(hr) + ")";
            ok = false;
        }
    }
    if (ok && sampleCount > 1) {
        D3D11_TEXTURE2D_DESC rd = td;
        rd.MiscFlags = 0;
        if (FAILED(dev->CreateTexture2D(&rd, nullptr, &mZcD3d11Resolve)) || !mZcD3d11Resolve) {
            outReason = "D3D11 zero-copy MSAA resolve texture creation failed";
            ok = false;
        }
    }
    dev5->Release();
    if (ok) {
        ok = mNvenc->attachSharedInputs(texHandles, kZcSlots, fenceHandle, outReason);
    }
    for (HANDLE hnd : texHandles) {
        if (hnd) CloseHandle(hnd);
    }
    if (fenceHandle) CloseHandle(fenceHandle);
    return ok;
}

void DxgiCapture::releaseZeroCopyProducerLocked() {
    // Make sure the game queue finished every CopyResource that references our shared textures.
    if (mZcD3d12Fence && mZcFenceValue > 0 && mZcD3d12Fence->GetCompletedValue() < mZcFenceValue) {
        HANDLE ev = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (ev) {
            if (SUCCEEDED(mZcD3d12Fence->SetEventOnCompletion(mZcFenceValue, ev))) {
                WaitForSingleObject(ev, 2000);
            }
            CloseHandle(ev);
        }
    }
    for (int i = 0; i < kZcSlots; ++i) {
        if (mZcD3d12Cmd[i])   { mZcD3d12Cmd[i]->Release();   mZcD3d12Cmd[i]   = nullptr; }
        if (mZcD3d12Alloc[i]) { mZcD3d12Alloc[i]->Release(); mZcD3d12Alloc[i] = nullptr; }
        if (mZcD3d12Tex[i])   { mZcD3d12Tex[i]->Release();   mZcD3d12Tex[i]   = nullptr; }
        if (mZcD3d11Tex[i])   { mZcD3d11Tex[i]->Release();   mZcD3d11Tex[i]   = nullptr; }
        mZcD3d12SlotFence[i] = 0;
    }
    if (mZcD3d12FenceEvent) { CloseHandle(mZcD3d12FenceEvent); mZcD3d12FenceEvent = nullptr; }
    if (mZcD3d12Fence)   { mZcD3d12Fence->Release();   mZcD3d12Fence   = nullptr; }
    if (mZcD3d12Dev)     { mZcD3d12Dev->Release();     mZcD3d12Dev     = nullptr; }
    if (mZcD3d11Resolve) { mZcD3d11Resolve->Release(); mZcD3d11Resolve = nullptr; }
    if (mZcD3d11Fence)   { mZcD3d11Fence->Release();   mZcD3d11Fence   = nullptr; }
    if (mZcD3d11Dev)     { mZcD3d11Dev->Release();     mZcD3d11Dev     = nullptr; }
    mZcFenceValue = 0;
}

bool DxgiCapture::startZeroCopy(
    const std::string& backend,
    int w,
    int h,
    DXGI_FORMAT fmt,
    const FfmpegConfig& ffCfg,
    std::string& outReason
) {
    std::string probeReason;
    if (!NvencEncoder::probeAvailable(probeReason)) {
        outReason = probeReason;
        return false;
    }

    const DXGI_FORMAT inFmt = (backend == "opengl") ? DXGI_FORMAT_B8G8R8A8_UNORM : toVpUnormFormat(fmt);
    if (inFmt == DXGI_FORMAT_UNKNOWN) {
        outReason = "Backbuffer DXGI_FORMAT=" + std::to_string(static_cast<int>(fmt)) + " unsupported by zero-copy";
        return false;
    }

    ID3D12Device* dev12 = nullptr;
    ID3D11Device* dev11 = nullptr;
    UINT samples = 1;
    {
        ScopedCs lock(&mRenderCs);
        if (mObservedSwapChain && backend == "d3d12") {
            mObservedSwapChain->GetDevice(kIID_ID3D12Device, reinterpret_cast<void**>(&dev12));
        } else if (mObservedSwapChain && backend == "d3d11") {
            mObservedSwapChain->GetDevice(__uuidof(ID3D11Device), reinterpret_cast<void**>(&dev11));
            samples = mSampleCount;
        }
    }
    if ((backend == "d3d12" && !dev12) || (backend == "d3d11" && !dev11)) {
        outReason = "Game " + backend + " device not available for zero-copy";
        return false;
    }

    NvencEncoderConfig ec{};
    ec.inWidth         = w;
    ec.inHeight        = h;
    ec.inFormat        = inFmt;
    ec.outWidth        = ffCfg.outputWidth > 0 ? ffCfg.outputWidth : ((w + 1) & ~1);
    ec.outHeight       = ffCfg.outputHeight > 0 ? ffCfg.outputHeight : ((h + 1) & ~1);
    ec.letterboxAspect = ffCfg.letterboxAspect;
    ec.fps             = ffCfg.fps;
    ec.codec           = ffCfg.codec;
    ec.crf             = ffCfg.crf;
    ec.bitrateKbps     = ffCfg.bitrateKbps;
    ec.ffmpegPath      = ffCfg.ffmpegPath;
    ec.outputPath      = ffCfg.outputPath;
    ec.fastStop        = ffCfg.fastStop;
    if (dev12) {
        ec.adapterLuid    = dev12->GetAdapterLuid();
        ec.hasAdapterLuid = true;
    } else if (dev11) {
        IDXGIDevice* dxgiDev = nullptr;
        if (SUCCEEDED(dev11->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDev))) && dxgiDev) {
            IDXGIAdapter* adapter = nullptr;
            if (SUCCEEDED(dxgiDev->GetAdapter(&adapter)) && adapter) {
                DXGI_ADAPTER_DESC ad{};
                if (SUCCEEDED(adapter->GetDesc(&ad))) {
                    ec.adapterLuid    = ad.AdapterLuid;
                    ec.hasAdapterLuid = true;
                }
                adapter->Release();
            }
            dxgiDev->Release();
        }
    }

    auto enc = std::make_unique<NvencEncoder>();
    bool ok = enc->initialize(ec, outReason);
    if (ok) {
        ScopedCs lock(&mRenderCs);
        mNvenc = std::move(enc);
        if (backend == "d3d12") {
            ok = initZeroCopyD3d12(dev12, inFmt, w, h, outReason);
        } else if (backend == "d3d11") {
            ok = initZeroCopyD3d11(dev11, inFmt, w, h, samples, outReason);
        } else {
            // OpenGL: dedicated interop producer device -> shared NT textures + shared fence -> encoder device.
            ID3D11Device* interopDev = createInteropDeviceOnLuid(mNvenc->adapterLuid(), outReason);
            ok = interopDev && initZeroCopyD3d11(interopDev, inFmt, w, h, 1, outReason);
            if (interopDev) interopDev->Release();
        }
        if (ok) {
            mZcW          = w;
            mZcH          = h;
            mZcFmt        = inFmt;
            mZcFenceValue = 0;
            mGlZcReady    = false;
            mGlZcFailed   = false;
        }
    }
    if (dev12) dev12->Release();
    if (dev11) dev11->Release();

    if (!ok) {
        std::unique_ptr<NvencEncoder> failed;
        {
            ScopedCs lock(&mRenderCs);
            failed = std::move(mNvenc);
            releaseZeroCopyProducerLocked();
        }
        if (failed) failed->finish(3000, true);
        return false;
    }
    return true;
}

bool DxgiCapture::fallbackToPipeLocked(const std::string& reason) {
    // One-shot runtime fallback (render thread, before any zero-copy frame was submitted).
    std::unique_ptr<NvencEncoder> enc = std::move(mNvenc);
    mZeroCopyActive.store(false, std::memory_order_release);
    if (enc) enc->finish(3000, true);
    releaseZeroCopyProducerLocked();
    mActivePipeline = "pipe";
    mFallbackReason = reason;

    std::string err;
    const size_t frameBytes = static_cast<size_t>(mRecWidth) * static_cast<size_t>(mRecHeight) * 4;
    bool ok = mFfmpeg.start(mRecFfCfg, err);
    if (ok && !allocateCpuRing(frameBytes)) {
        err = "Failed to allocate CPU frame queue";
        ok  = false;
    }
    if (ok && !startEncoderThread()) {
        err = "Failed to start encoder I/O thread";
        ok  = false;
    }
    if (ok && mRecBackend == "d3d12" && !startD3d12ReadbackThread()) {
        err = "Failed to start D3D12 readback worker thread";
        ok  = false;
    }
    if (!ok) {
        stopD3d12ReadbackThread();
        stopEncoderThread();
        mFfmpeg.stop(2000);
        freeCpuRing();
        setLastError("Zero-copy -> pipe fallback failed: " + err);
        mRecording.store(false, std::memory_order_release);
        return false;
    }
    return true;
}

void DxgiCapture::captureZeroCopyD3d12Locked(
    IDXGISwapChain* sc,
    ID3D12CommandQueue* queue,
    uint64_t copies,
    bool isLockstep
) {
    if (!mNvenc || !mZcD3d12Fence || !gOrigExecuteCommandLists) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        return;
    }
    UINT bbIdx = 0;
    IDXGISwapChain3* sc3 = nullptr;
    if (SUCCEEDED(sc->QueryInterface(__uuidof(IDXGISwapChain3), reinterpret_cast<void**>(&sc3))) && sc3) {
        bbIdx = sc3->GetCurrentBackBufferIndex();
        sc3->Release();
    }
    ID3D12Resource* bb = nullptr;
    if (FAILED(sc->GetBuffer(bbIdx, __uuidof(ID3D12Resource), reinterpret_cast<void**>(&bb))) || !bb) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        return;
    }
    const D3D12_RESOURCE_DESC bd = bb->GetDesc();
    mD3dWidth  = static_cast<int>(bd.Width);
    mD3dHeight = static_cast<int>(bd.Height);
    mD3dFormat = bd.Format;
    if (static_cast<int>(bd.Width) != mZcW || static_cast<int>(bd.Height) != mZcH) {
        bb->Release();
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        if (!mResizeMismatch.exchange(true)) {
            setLastError("D3D12 SwapChain resolution changed during zero-copy capture (" + std::to_string(mZcW) + "x" +
                         std::to_string(mZcH) + " -> " + std::to_string(bd.Width) + "x" + std::to_string(bd.Height) + ")");
        }
        return;
    }
    mResizeMismatch.store(false);

    const int slot = acquireZeroCopySlot(isLockstep);
    if (slot < 0) {
        bb->Release();
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("Zero-copy NVENC input ring full; dropped frame");
        return;
    }

    // Verify the D3D12 GPU has truly completed this slot's previous command allocator before Reset()
    // (protects against DEVICE_REMOVED when NvencEncoder fails or cancels a slot without waiting on mFence).
    const uint64_t prevSlotFv = mZcD3d12SlotFence[slot];
    if (prevSlotFv > 0 && mZcD3d12Fence->GetCompletedValue() < prevSlotFv) {
        if (!mZcD3d12FenceEvent) {
            mZcD3d12FenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        }
        if (mZcD3d12FenceEvent && SUCCEEDED(mZcD3d12Fence->SetEventOnCompletion(prevSlotFv, mZcD3d12FenceEvent))) {
            WaitForSingleObject(mZcD3d12FenceEvent, 2000);
        }
        if (mZcD3d12Fence->GetCompletedValue() < prevSlotFv) {
            bb->Release();
            mNvenc->cancelSlot(slot);
            mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
            setLastError("D3D12 zero-copy slot fence timed out before allocator reset");
            return;
        }
    }

    ID3D12CommandAllocator*    alloc = mZcD3d12Alloc[slot];
    ID3D12GraphicsCommandList* cmd   = mZcD3d12Cmd[slot];
    if (FAILED(alloc->Reset()) || FAILED(cmd->Reset(alloc, nullptr))) {
        bb->Release();
        mNvenc->cancelSlot(slot);
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("D3D12 zero-copy command list reset failed");
        return;
    }

    D3D12_RESOURCE_BARRIER pre[2]{};
    pre[0].Type                   = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    pre[0].Transition.pResource   = bb;
    pre[0].Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    pre[0].Transition.StateBefore = D3D12_RESOURCE_STATE_PRESENT;
    pre[0].Transition.StateAfter  = D3D12_RESOURCE_STATE_COPY_SOURCE;
    pre[1].Type                   = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    pre[1].Transition.pResource   = mZcD3d12Tex[slot];
    pre[1].Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    pre[1].Transition.StateBefore = D3D12_RESOURCE_STATE_COMMON;
    pre[1].Transition.StateAfter  = D3D12_RESOURCE_STATE_COPY_DEST;
    cmd->ResourceBarrier(2, pre);

    cmd->CopyResource(mZcD3d12Tex[slot], bb);

    D3D12_RESOURCE_BARRIER post[2] = {pre[0], pre[1]};
    post[0].Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_SOURCE;
    post[0].Transition.StateAfter  = D3D12_RESOURCE_STATE_PRESENT;
    post[1].Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
    post[1].Transition.StateAfter  = D3D12_RESOURCE_STATE_COMMON;
    cmd->ResourceBarrier(2, post);

    const HRESULT hr = cmd->Close();
    bb->Release();
    if (FAILED(hr)) {
        mNvenc->cancelSlot(slot);
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("D3D12 zero-copy command list Close failed");
        return;
    }
    ID3D12CommandList* lists[1] = {cmd};
    gOrigExecuteCommandLists(queue, 1, lists);
    const uint64_t fv = ++mZcFenceValue;
    if (FAILED(queue->Signal(mZcD3d12Fence, fv))) {
        mZcD3d12SlotFence[slot] = fv;
        mNvenc->cancelSlot(slot);
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("D3D12 zero-copy shared fence Signal failed");
        return;
    }
    mZcD3d12SlotFence[slot] = fv;
    mNvenc->submitSlot(slot, fv, copies);
    noteSubmittedLocked(copies);
}

void DxgiCapture::captureZeroCopyD3d11Locked(
    ID3D11DeviceContext* ctx,
    ID3D11Texture2D* bb,
    const D3D11_TEXTURE2D_DESC& desc,
    uint64_t copies,
    bool isLockstep
) {
    if (!mNvenc || !mZcD3d11Fence) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        return;
    }
    if (static_cast<int>(desc.Width) != mZcW || static_cast<int>(desc.Height) != mZcH) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        if (!mResizeMismatch.exchange(true)) {
            setLastError("D3D11 SwapChain resolution changed during zero-copy capture");
        }
        return;
    }
    mResizeMismatch.store(false);

    ID3D11DeviceContext4* ctx4 = nullptr;
    if (FAILED(ctx->QueryInterface(__uuidof(ID3D11DeviceContext4), reinterpret_cast<void**>(&ctx4))) || !ctx4) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("ID3D11DeviceContext4 unavailable for zero-copy fence signal");
        return;
    }
    const int slot = acquireZeroCopySlot(isLockstep);
    if (slot < 0) {
        ctx4->Release();
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("Zero-copy NVENC input ring full; dropped frame");
        return;
    }
    ID3D11Resource* src = bb;
    if (desc.SampleDesc.Count > 1 && mZcD3d11Resolve) {
        ctx->ResolveSubresource(mZcD3d11Resolve, 0, bb, 0, toNonTypelessFormat(desc.Format));
        src = mZcD3d11Resolve;
    }
    ctx->CopyResource(mZcD3d11Tex[slot], src);
    const uint64_t fv = ++mZcFenceValue;
    ctx4->Signal(mZcD3d11Fence, fv);
    ctx4->Release();
    ctx->Flush();
    mNvenc->submitSlot(slot, fv, copies);
    noteSubmittedLocked(copies);
}

bool DxgiCapture::initGlInteropLocked(std::string& outReason) {
    if (!mNvenc || !mZcD3d11Dev || !mZcD3d11Fence) {
        outReason = "zero-copy GL interop producer not initialized";
        return false;
    }
    if (!gGl.interopLoaded) {
        HMODULE glMod = GetModuleHandleW(L"opengl32.dll");
        gGl.wglDXOpenDeviceNV       = reinterpret_cast<WglDxOpenDeviceFn>(loadGlExt("wglDXOpenDeviceNV"));
        gGl.wglDXCloseDeviceNV      = reinterpret_cast<WglDxCloseDeviceFn>(loadGlExt("wglDXCloseDeviceNV"));
        gGl.wglDXRegisterObjectNV   = reinterpret_cast<WglDxRegisterObjectFn>(loadGlExt("wglDXRegisterObjectNV"));
        gGl.wglDXUnregisterObjectNV = reinterpret_cast<WglDxUnregisterObjectFn>(loadGlExt("wglDXUnregisterObjectNV"));
        gGl.wglDXLockObjectsNV      = reinterpret_cast<WglDxLockObjectsFn>(loadGlExt("wglDXLockObjectsNV"));
        gGl.wglDXUnlockObjectsNV    = reinterpret_cast<WglDxLockObjectsFn>(loadGlExt("wglDXUnlockObjectsNV"));
        gGl.glGenFramebuffers       = reinterpret_cast<GlGenFramebuffersFn>(loadGlExt("glGenFramebuffers"));
        gGl.glDeleteFramebuffers    = reinterpret_cast<GlDeleteFramebuffersFn>(loadGlExt("glDeleteFramebuffers"));
        gGl.glFramebufferTexture2D  = reinterpret_cast<GlFramebufferTexture2DFn>(loadGlExt("glFramebufferTexture2D"));
        gGl.glCheckFramebufferStatus = reinterpret_cast<GlCheckFramebufferStatusFn>(loadGlExt("glCheckFramebufferStatus"));
        gGl.glBlitFramebuffer       = reinterpret_cast<GlBlitFramebufferFn>(loadGlExt("glBlitFramebuffer"));
        if (glMod) {
            gGl.glGenTextures    = reinterpret_cast<GlGenTexturesFn>(GetProcAddress(glMod, "glGenTextures"));
            gGl.glDeleteTextures = reinterpret_cast<GlDeleteTexturesFn>(GetProcAddress(glMod, "glDeleteTextures"));
            gGl.glBindTexture    = reinterpret_cast<GlBindTextureFn>(GetProcAddress(glMod, "glBindTexture"));
            gGl.glIsEnabled      = reinterpret_cast<GlIsEnabledFn>(GetProcAddress(glMod, "glIsEnabled"));
            gGl.glEnable         = reinterpret_cast<GlCapFn>(GetProcAddress(glMod, "glEnable"));
            gGl.glDisable        = reinterpret_cast<GlCapFn>(GetProcAddress(glMod, "glDisable"));
        }
        gGl.interopLoaded = true;
    }
    if (!gGl.wglDXOpenDeviceNV || !gGl.wglDXCloseDeviceNV || !gGl.wglDXRegisterObjectNV ||
        !gGl.wglDXUnregisterObjectNV || !gGl.wglDXLockObjectsNV || !gGl.wglDXUnlockObjectsNV ||
        !gGl.glGenFramebuffers || !gGl.glDeleteFramebuffers || !gGl.glFramebufferTexture2D ||
        !gGl.glCheckFramebufferStatus || !gGl.glBlitFramebuffer || !gGl.glBindFramebuffer || !gGl.glGenTextures ||
        !gGl.glDeleteTextures || !gGl.glBindTexture || !gGl.glIsEnabled || !gGl.glEnable || !gGl.glDisable) {
        outReason = "WGL_NV_DX_interop2 / FBO blit entry points missing";
        return false;
    }

    mGlZcDevice = gGl.wglDXOpenDeviceNV(mZcD3d11Dev);
    if (!mGlZcDevice) {
        outReason = "wglDXOpenDeviceNV failed (err=" + std::to_string(GetLastError()) + ")";
        return false;
    }
    mGlZcCtx = gGl.wglGetCurrentContext();

    GLint prevTex = 0;
    gGl.glGetIntegerv(kGL_TEXTURE_BINDING_2D, &prevTex);
    D3D11_TEXTURE2D_DESC stageDesc{};
    mZcD3d11Tex[0]->GetDesc(&stageDesc);
    stageDesc.MiscFlags = 0;
    stageDesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    for (int i = 0; i < kZcSlots; ++i) {
        const HRESULT hr = mZcD3d11Dev->CreateTexture2D(&stageDesc, nullptr, &mGlZcStage[i]);
        if (FAILED(hr) || !mGlZcStage[i]) {
            outReason = "GL interop staging texture creation failed (hr=" + hrHexStr(hr) + ")";
            return false;
        }
    }
    gGl.glGenTextures(kZcSlots, mGlZcTex);
    gGl.glGenFramebuffers(kZcSlots, mGlZcFbo);
    for (int i = 0; i < kZcSlots; ++i) {
        gGl.glBindTexture(kGL_TEXTURE_2D, mGlZcTex[i]); // materialize the texture object name
        mGlZcObjs[i] = gGl.wglDXRegisterObjectNV(mGlZcDevice, mGlZcStage[i], mGlZcTex[i], kGL_TEXTURE_2D,
                                                 kWGL_ACCESS_WRITE_DISCARD_NV);
        if (!mGlZcObjs[i]) {
            gGl.glBindTexture(kGL_TEXTURE_2D, static_cast<GLuint>(prevTex));
            outReason = "wglDXRegisterObjectNV failed (slot " + std::to_string(i) +
                        ", err=" + std::to_string(GetLastError()) + ")";
            return false;
        }
    }
    gGl.glBindTexture(kGL_TEXTURE_2D, static_cast<GLuint>(prevTex));

    // Validate FBO completeness once (locked).
    GLint prevDraw = 0;
    gGl.glGetIntegerv(kGL_DRAW_FRAMEBUFFER_BINDING, &prevDraw);
    bool complete = false;
    if (gGl.wglDXLockObjectsNV(mGlZcDevice, 1, &mGlZcObjs[0])) {
        gGl.glBindFramebuffer(kGL_DRAW_FRAMEBUFFER, mGlZcFbo[0]);
        gGl.glFramebufferTexture2D(kGL_DRAW_FRAMEBUFFER, kGL_COLOR_ATTACHMENT0, kGL_TEXTURE_2D, mGlZcTex[0], 0);
        complete = (gGl.glCheckFramebufferStatus(kGL_DRAW_FRAMEBUFFER) == kGL_FRAMEBUFFER_COMPLETE);
        gGl.glBindFramebuffer(kGL_DRAW_FRAMEBUFFER, static_cast<GLuint>(prevDraw));
        gGl.wglDXUnlockObjectsNV(mGlZcDevice, 1, &mGlZcObjs[0]);
    }
    if (!complete) {
        outReason = "interop FBO incomplete";
        return false;
    }
    mGlZcReady = true;
    return true;
}

void DxgiCapture::releaseGlInteropLocked() {
    if (mGlZcDevice && gGl.wglDXUnregisterObjectNV) {
        for (int i = 0; i < kZcSlots; ++i) {
            if (mGlZcObjs[i]) {
                gGl.wglDXUnregisterObjectNV(mGlZcDevice, mGlZcObjs[i]);
                mGlZcObjs[i] = nullptr;
            }
        }
        if (gGl.wglDXCloseDeviceNV) gGl.wglDXCloseDeviceNV(mGlZcDevice);
    }
    mGlZcDevice = nullptr;
    if (mGlZcFbo[0] && gGl.glDeleteFramebuffers) gGl.glDeleteFramebuffers(kZcSlots, mGlZcFbo);
    if (mGlZcTex[0] && gGl.glDeleteTextures) gGl.glDeleteTextures(kZcSlots, mGlZcTex);
    for (int i = 0; i < kZcSlots; ++i) {
        mGlZcFbo[i]  = 0;
        mGlZcTex[i]  = 0;
        mGlZcObjs[i] = nullptr;
        if (mGlZcStage[i]) {
            mGlZcStage[i]->Release();
            mGlZcStage[i] = nullptr;
        }
    }
    mGlZcCtx   = nullptr;
    mGlZcReady = false;
}

void DxgiCapture::captureZeroCopyGlLocked(int w, int h, uint64_t copies, bool isLockstep) {
    if (!mNvenc || !mGlZcReady || gGl.wglGetCurrentContext() != mGlZcCtx) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        return;
    }
    if (w != mZcW || h != mZcH) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        if (!mResizeMismatch.exchange(true)) {
            setLastError("OpenGL framebuffer size changed during zero-copy capture");
        }
        return;
    }
    mResizeMismatch.store(false);

    const int slot = acquireZeroCopySlot(isLockstep);
    if (slot < 0) {
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("Zero-copy NVENC input ring full; dropped frame");
        return;
    }
    if (!gGl.wglDXLockObjectsNV(mGlZcDevice, 1, &mGlZcObjs[slot])) {
        mNvenc->cancelSlot(slot);
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("wglDXLockObjectsNV failed");
        return;
    }

    GLint prevRead = 0, prevDraw = 0, prevReadBuf = kGL_BACK;
    gGl.glGetIntegerv(kGL_READ_FRAMEBUFFER_BINDING, &prevRead);
    gGl.glGetIntegerv(kGL_DRAW_FRAMEBUFFER_BINDING, &prevDraw);
    gGl.glGetIntegerv(kGL_READ_BUFFER, &prevReadBuf);
    const bool scissor = gGl.glIsEnabled(kGL_SCISSOR_TEST) != 0;
    const bool srgb    = gGl.glIsEnabled(kGL_FRAMEBUFFER_SRGB) != 0;
    if (scissor) gGl.glDisable(kGL_SCISSOR_TEST);
    if (srgb) gGl.glDisable(kGL_FRAMEBUFFER_SRGB);

    gGl.glBindFramebuffer(kGL_READ_FRAMEBUFFER, 0);
    gGl.glReadBuffer(kGL_BACK);
    gGl.glBindFramebuffer(kGL_DRAW_FRAMEBUFFER, mGlZcFbo[slot]);
    gGl.glFramebufferTexture2D(kGL_DRAW_FRAMEBUFFER, kGL_COLOR_ATTACHMENT0, kGL_TEXTURE_2D, mGlZcTex[slot], 0);
    // GL rows are bottom-up, D3D rows are top-down: flip vertically during the blit.
    gGl.glBlitFramebuffer(0, 0, w, h, 0, h, w, 0, kGL_COLOR_BUFFER_BIT, kGL_NEAREST);

    gGl.glBindFramebuffer(kGL_DRAW_FRAMEBUFFER, static_cast<GLuint>(prevDraw));
    gGl.glBindFramebuffer(kGL_READ_FRAMEBUFFER, static_cast<GLuint>(prevRead));
    gGl.glReadBuffer(static_cast<GLenum>(prevReadBuf));
    if (scissor) gGl.glEnable(kGL_SCISSOR_TEST);
    if (srgb) gGl.glEnable(kGL_FRAMEBUFFER_SRGB);

    gGl.wglDXUnlockObjectsNV(mGlZcDevice, 1, &mGlZcObjs[slot]);

    // Order the encoder's GPU wait after the GL blit: signal the shared fence on the interop producer device.
    uint64_t fv = 0;
    ID3D11DeviceContext* ictx = nullptr;
    mZcD3d11Dev->GetImmediateContext(&ictx);
    if (ictx) {
        // VRAM->VRAM copy from the interop-registered texture into the NT-shared encoder input slot.
        ictx->CopyResource(mZcD3d11Tex[slot], mGlZcStage[slot]);
        ID3D11DeviceContext4* ictx4 = nullptr;
        if (SUCCEEDED(ictx->QueryInterface(__uuidof(ID3D11DeviceContext4), reinterpret_cast<void**>(&ictx4))) && ictx4) {
            fv = ++mZcFenceValue;
            ictx4->Signal(mZcD3d11Fence, fv);
            ictx4->Release();
        }
        ictx->Flush();
        ictx->Release();
    }
    if (fv == 0) {
        mNvenc->cancelSlot(slot);
        mFramesDropped.fetch_add(copies, std::memory_order_relaxed);
        setLastError("GL interop fence signal failed");
        return;
    }
    mNvenc->submitSlot(slot, fv, copies);
    noteSubmittedLocked(copies);
}

// CPU ring buffer & async encoder thread

bool DxgiCapture::allocateCpuRing(size_t frameBytes) {
    if (frameBytes == 0) return false;

    // Size the queue from frame bytes against a ~512 MB budget (4..32 slots).
    size_t slots = kCpuRingBudget / frameBytes;
    slots = std::clamp<size_t>(slots, static_cast<size_t>(kMinCpuRingSlots), static_cast<size_t>(kMaxCpuRingSlots));

    std::vector<std::unique_ptr<uint8_t[]>> buffers;
    while (slots >= static_cast<size_t>(kMinCpuRingSlots)) {
        buffers.clear();
        bool ok = true;
        try {
            buffers.reserve(slots);
            for (size_t i = 0; i < slots; ++i) {
                // Uninitialized allocation: pages commit lazily, no 0.5 GB memset at start.
                buffers.emplace_back(new uint8_t[frameBytes]);
            }
        } catch (const std::bad_alloc&) {
            ok = false;
        }
        if (ok) break;
        slots /= 2;
    }
    if (buffers.size() < static_cast<size_t>(kMinCpuRingSlots)) {
        return false;
    }

    ScopedCs qLock(&mQueueCs);
    mFreeSlots.clear();
    mReadySlots.clear();
    mCpuBuffers = std::move(buffers);
    for (int i = 0; i < static_cast<int>(mCpuBuffers.size()); ++i) {
        mFreeSlots.push_back(i);
    }
    mFrameBytes = frameBytes;
    mCpuRingSlots.store(static_cast<int>(mCpuBuffers.size()), std::memory_order_release);
    return true;
}

void DxgiCapture::freeCpuRing() {
    ScopedCs qLock(&mQueueCs);
    mFreeSlots.clear();
    mReadySlots.clear();
    mCpuBuffers.clear();
    mFrameBytes = 0;
}

DWORD WINAPI DxgiCapture::encoderThreadProc(LPVOID param) {
    static_cast<DxgiCapture*>(param)->encoderLoop();
    return 0;
}

void DxgiCapture::encoderLoop() {
    while (true) {
        int slot = -1;
        {
            ScopedCs qLock(&mQueueCs);
            if (!mReadySlots.empty()) {
                slot = mReadySlots.front();
                mReadySlots.pop_front();
            }
        }

        if (slot >= 0) {
            std::string err;
            const uint8_t* buf = mCpuBuffers[static_cast<size_t>(slot)].get();
            if (!mFfmpeg.writeFrame(buf, mFrameBytes, err)) {
                setLastError(err);
                mRecording.store(false, std::memory_order_release);
            }
            {
                ScopedCs qLock(&mQueueCs);
                mFreeSlots.push_back(slot);
            }
            SetEvent(mQueueSpaceEvent);
            continue;
        }

        if (mStoppingEncoder.load(std::memory_order_acquire)) {
            break;
        }
        WaitForSingleObject(mQueueReadyEvent, 50);
    }
}

bool DxgiCapture::startEncoderThread() {
    mStoppingEncoder.store(false, std::memory_order_release);
    ResetEvent(mQueueReadyEvent);
    mEncoderThread = CreateThread(nullptr, 0, &DxgiCapture::encoderThreadProc, this, 0, nullptr);
    return mEncoderThread != nullptr;
}

bool DxgiCapture::stopEncoderThread() {
    mStoppingEncoder.store(true, std::memory_order_release);
    if (mQueueReadyEvent) SetEvent(mQueueReadyEvent);
    if (!mEncoderThread) return true;

    DWORD wr = WaitForSingleObject(mEncoderThread, 8000);
    if (wr != WAIT_OBJECT_0) {
        // Prevent UAF: abort FFmpeg stdin & cancel blocked synchronous I/O before freeing CPU ring buffers.
        mFfmpeg.abortForShutdown();
        CancelSynchronousIo(mEncoderThread);
        wr = WaitForSingleObject(mEncoderThread, 5000);
    }

    const bool exited = (wr == WAIT_OBJECT_0);
    CloseHandle(mEncoderThread);
    mEncoderThread = nullptr;
    return exited;
}

// Serialized control APIs (protected by mControlCs)

bool DxgiCapture::startCapture(const StartCaptureRequest& req, std::string& outError) {
    ScopedCs ctrlLock(&mControlCs);

    if (mRecording.load(std::memory_order_acquire)) {
        outError = "Capture is already active";
        return false;
    }

    // Reap any leftover worker/encoder resources from a previous FFmpeg/NVENC runtime error before starting anew.
    if (mEncoderThread != nullptr || mD3d12WorkerThread != nullptr || mFfmpeg.isRunning() ||
        mZeroCopyActive.load(std::memory_order_acquire) || mNvenc != nullptr) {
        stopCapture();
    }

    if (!req.captureBackend.empty()) {
        bool valid = false;
        std::string norm = normalizePreferredBackend(req.captureBackend, valid);
        if (!valid) {
            outError = "Unsupported captureBackend '" + req.captureBackend + "' (expected auto|d3d12|d3d11|opengl)";
            setLastError(outError);
            return false;
        }
        ScopedCs lock(&mRenderCs);
        mPreferredBackend = norm;
    }

    ensureLazyBackendHooks();

    int curW = 0;
    int curH = 0;
    DXGI_FORMAT curFmt = DXGI_FORMAT_UNKNOWN;
    std::string backend;
    std::string pixFmt;

    {
        ScopedCs lock(&mRenderCs);
        resolveEffectiveBackendLocked(backend, curW, curH, curFmt, pixFmt);
        mStageWriteIdx   = 0;
        mGlPboWriteIdx   = 0;
        mD3d12WriteIdx   = 0;
        for (int i = 0; i < kStagingSlots; ++i) {
            mStageCopies[i]       = 0;
            mGlPboCopies[i]       = 0;
            mD3d12Slots[i].copies = 0;
        }
        mRecVirtAnchored = false;
        mPacedSubmits    = 0;
    }

    if ((backend != "opengl" && backend != "d3d11" && backend != "d3d12") || curW <= 0 || curH <= 0) {
        outError = "No active OpenGL, D3D11, or D3D12 renderer observed yet (preferredBackend=" + mPreferredBackend + ")";
        setLastError(outError);
        return false;
    }
    if (backend == "d3d11" && !isSupported8BitDxgiFormat(curFmt)) {
        outError = "Unsupported D3D11 backbuffer DXGI_FORMAT=" + std::to_string(static_cast<int>(curFmt)) +
                   " (8-bit BGRA/RGBA required)";
        setLastError(outError);
        return false;
    }
    if (backend == "d3d12" && !isSupportedD3d12Format(curFmt)) {
        outError = "Unsupported D3D12 backbuffer DXGI_FORMAT=" + std::to_string(static_cast<int>(curFmt)) +
                   " (8-bit BGRA/RGBA or R10G10B10A2_UNORM required)";
        setLastError(outError);
        return false;
    }

    const int fps = std::clamp(req.fps > 0 ? req.fps : 60, 1, 240);

    if (req.hasTimeScale) {
        VirtualClock::instance().setTimeScale(req.timeScale);
    }

    FfmpegConfig ffCfg{};
    ffCfg.outputPath      = req.outputPath;
    ffCfg.ffmpegPath      = req.ffmpegPath;
    ffCfg.codec           = req.codec.empty() ? "h264_nvenc" : req.codec;
    ffCfg.pixelFormat     = (backend == "opengl") ? "bgra" : pixelFormatForDxgi(curFmt);
    ffCfg.vflip           = (backend == "opengl");
    ffCfg.lockstep        = req.hasFrameStep ? req.frameStep : VirtualClock::instance().isFrameStepMode();
    ffCfg.width           = curW;
    ffCfg.height          = curH;
    ffCfg.outputWidth     = req.outputWidth > 0 ? ((req.outputWidth + 1) & ~1) : 0;
    ffCfg.outputHeight    = req.outputHeight > 0 ? ((req.outputHeight + 1) & ~1) : 0;
    ffCfg.letterboxAspect = (std::isfinite(req.letterboxAspect) && req.letterboxAspect > 0.0) ? req.letterboxAspect : 0.0;
    ffCfg.fps             = fps;
    ffCfg.bitrateKbps  = req.bitrateKbps;
    ffCfg.crf          = req.crf > 0 ? req.crf : 16;
    ffCfg.fastStop     = req.fastStop;

    // Reset per-frame telemetry for this take.
    mTmGapUs.store(0);      mTmGapN.store(0);
    mTmPresentUs.store(0);  mTmPresentN.store(0);
    mTmReadbackUs.store(0); mTmReadbackN.store(0);
    mTmEncodeUs.store(0);   mTmEncodeN.store(0);

    // Pipeline selection: "pipe" (universal) | "nvenc_zerocopy" / "auto" (VRAM zero-copy with automatic fallback).
    const std::string requestedPipeline = normalizeCapturePipeline(req.capturePipeline);
    const bool        nvencCodec        = (ffCfg.codec == "hevc_nvenc" || ffCfg.codec == "h264_nvenc" ||
                                           ffCfg.codec == "hevc" || ffCfg.codec == "h265" || ffCfg.codec == "h264" ||
                                           ffCfg.codec == "nvenc");
    bool        zcStarted = false;
    std::string zcReason;
    if (requestedPipeline != "pipe") {
        if (!nvencCodec) {
            zcReason = "codec " + ffCfg.codec + " requires the standard pipe (zero-copy needs hevc_nvenc/h264_nvenc)";
        } else {
            FfmpegConfig zcCfg = ffCfg;
            if (zcCfg.codec == "hevc" || zcCfg.codec == "h265") zcCfg.codec = "hevc_nvenc";
            if (zcCfg.codec == "h264" || zcCfg.codec == "nvenc") zcCfg.codec = "h264_nvenc";
            zcStarted = startZeroCopy(backend, curW, curH, curFmt, zcCfg, zcReason);
        }
    }

    const size_t frameBytes = static_cast<size_t>(curW) * static_cast<size_t>(curH) * 4;
    if (!zcStarted) {
        if (!mFfmpeg.start(ffCfg, outError)) {
            setLastError(outError);
            return false;
        }
        if (!allocateCpuRing(frameBytes)) {
            mFfmpeg.stop(2000);
            outError = "Failed to allocate CPU frame queue (" + std::to_string(frameBytes) + " bytes/frame)";
            setLastError(outError);
            return false;
        }
    }

    {
        ScopedCs lock(&mRenderCs);
        mRecFfCfg          = ffCfg;
        mRequestedPipeline = requestedPipeline;
        mActivePipeline    = zcStarted ? "nvenc_zerocopy" : "pipe";
        mFallbackReason    = (requestedPipeline != "pipe" && !zcStarted) ? zcReason : std::string();
        mRecFastStop       = req.fastStop;
        mTmLastSwapQpc     = 0;
        mZcFinalEncodeMs      = 0.0;
        mZcFinalFramesWritten = 0;
        mZcFinalDropped       = 0;
        mRecWidth        = curW;
        mRecHeight       = curH;
        mRecOutWidth     = ffCfg.outputWidth > 0 ? ffCfg.outputWidth : ((curW + 1) & ~1);
        mRecOutHeight    = ffCfg.outputHeight > 0 ? ffCfg.outputHeight : ((curH + 1) & ~1);
        mRecLetterbox    = ffCfg.letterboxAspect;
        mRecFps          = fps;
        mRecZeroDrop     = req.zeroDrop;
        mRecBackend      = backend;
        mRecOutputPath   = req.outputPath;
        mRecStartRealSec = VirtualClock::instance().realTimeSec();
        mRecVirtAnchored = false;
        mPacedSubmits    = 0;
        mMaxFrames       = req.maxFrames;
        mSubmittedBudget = 0;
    }
    mMaxFramesReached.store(false, std::memory_order_release);
    mFramesCaptured.store(0, std::memory_order_release);
    mFramesDropped.store(0, std::memory_order_release);
    mResizeMismatch.store(false, std::memory_order_release);
    mFlushRequested.store(false, std::memory_order_release);
    setLastError("");

    if (!zcStarted && !startEncoderThread()) {
        mFfmpeg.stop(2000);
        freeCpuRing();
        outError = "Failed to start encoder I/O thread";
        setLastError(outError);
        return false;
    }

    if (!zcStarted && backend == "d3d12" && !startD3d12ReadbackThread()) {
        stopEncoderThread();
        mFfmpeg.stop(2000);
        freeCpuRing();
        outError = "Failed to start D3D12 readback worker thread";
        setLastError(outError);
        return false;
    }

    // Re-anchor lockstep mode AFTER FFmpeg launch & buffer allocation so startup time does not shift t0.
    // Default watchdog during active lockstep capture is 1500ms (tolerates <0.7 FPS heavy PBR shaders).
    VirtualClock::instance().ensureWinmmHook();
    const bool activeLockstep = req.hasFrameStep ? req.frameStep : VirtualClock::instance().isFrameStepMode();
    if (req.hasFrameStep) {
        const double wd = (req.watchdogMs > 0.0) ? req.watchdogMs : (req.frameStep ? 1500.0 : 0.0);
        VirtualClock::instance().setFrameStepMode(req.frameStep, static_cast<double>(fps), wd);
    } else if (activeLockstep) {
        if (req.watchdogMs > 0.0) {
            VirtualClock::instance().setWatchdogMs(req.watchdogMs);
        } else if (VirtualClock::instance().snapshot().watchdogMs < 1500.0) {
            VirtualClock::instance().setWatchdogMs(1500.0);
        }
        VirtualClock::instance().resetWatchdogTriggers();
    } else {
        VirtualClock::instance().resetWatchdogTriggers();
    }

    mZeroCopyActive.store(zcStarted, std::memory_order_release);
    mRecording.store(true, std::memory_order_release);
    return true;
}

StopCaptureResult DxgiCapture::stopCapture() {
    ScopedCs ctrlLock(&mControlCs);
    StopCaptureResult res{};

    // Zero-copy NVENC branch (re-check inside mRenderCs in case fallbackToPipeLocked() raced before we locked)
    bool useZeroCopyTeardown = false;
    if (mZeroCopyActive.load(std::memory_order_acquire)) {
        bool glPending = false;
        {
            ScopedCs lock(&mRenderCs);
            useZeroCopyTeardown = mZeroCopyActive.load(std::memory_order_acquire) || (mNvenc != nullptr);
            glPending = useZeroCopyTeardown && mGlZcReady;
        }
        if (glPending && mRecording.load(std::memory_order_acquire) && mFlushDoneEvent) {
            ResetEvent(mFlushDoneEvent);
            mFlushRequested.store(true, std::memory_order_release);
            const int fps = mRecFps > 0 ? mRecFps : 60;
            WaitForSingleObject(mFlushDoneEvent, static_cast<DWORD>(std::max(500, (8 * 1000) / fps)));
            mFlushRequested.store(false, std::memory_order_release);
        }

        if (useZeroCopyTeardown) {
            bool leakDevice = false;
            NvencEncoder* enc = nullptr;
            {
                ScopedCs lock(&mRenderCs);
                // Re-verify: if fallbackToPipeLocked() ran during the flush wait, fall through to pipe teardown!
                if (!mZeroCopyActive.load(std::memory_order_acquire) && mNvenc == nullptr) {
                    useZeroCopyTeardown = false;
                } else {
                    mRecording.store(false, std::memory_order_release);
                    leakDevice = mGlZcReady;
                    enc        = mNvenc.get();
                }
            }
            if (useZeroCopyTeardown) {
                FfmpegStopResult ffRes{};
                uint64_t encDropped = 0;
                double   encMs      = 0.0;
                if (enc) {
                    ffRes      = enc->finish(15000, true);
                    encDropped = enc->framesDropped();
                    encMs      = enc->avgEncodeMs();
                }

                CaptureTelemetry tm{};
                std::unique_ptr<NvencEncoder> owned;
                {
                    ScopedCs lock(&mRenderCs);
                    if (leakDevice) {
                        mZcD3d11Dev    = nullptr;
                        mZcD3d11Fence  = nullptr;
                        for (int i = 0; i < kZcSlots; ++i) {
                            mZcD3d11Tex[i] = nullptr;
                            mGlZcStage[i]  = nullptr;
                        }
                        mGlZcDevice = nullptr;
                        mGlZcReady  = false;
                    }
                    releaseZeroCopyProducerLocked();
                    mZcFinalEncodeMs      = encMs;
                    mZcFinalFramesWritten = ffRes.framesWritten;
                    mZcFinalDropped       = encDropped;
                    owned                 = std::move(mNvenc);
                    mZeroCopyActive.store(false, std::memory_order_release);
                    tm = telemetrySnapshot();
                }
                owned.reset();

                res.ok               = ffRes.ok;
                res.outputPath       = ffRes.outputPath.empty() ? mRecOutputPath : ffRes.outputPath;
                res.codecUsed        = ffRes.codecUsed;
                res.framesWritten    = ffRes.framesWritten;
                res.framesCaptured   = mFramesCaptured.load(std::memory_order_acquire);
                res.framesDropped    = mFramesDropped.load(std::memory_order_acquire) + encDropped;
                res.watchdogTriggers = VirtualClock::instance().snapshot().watchdogTriggers;
                res.maxFramesReached = mMaxFramesReached.load(std::memory_order_acquire);
                res.durationSec      = mRecFps > 0 ? static_cast<double>(ffRes.framesWritten) / static_cast<double>(mRecFps) : 0.0;
                res.bytes            = ffRes.bytes;
                res.error            = ffRes.error;
                res.activePipeline   = "nvenc_zerocopy";
                res.fastStop         = mRecFastStop;
                res.telemetry        = tm;
                if (!res.ok && !res.error.empty()) {
                    setLastError(res.error);
                }
                return res;
            }
        }
    }

    // For OpenGL/D3D11 (render-thread readback), ask the render thread to emit in-flight readbacks on its next swap.
    // D3D12 drains asynchronously via its dedicated readback worker thread without needing an extra Present!
    if (mRecording.load(std::memory_order_acquire) && mRecBackend != "d3d12" &&
        !mMaxFramesReached.load(std::memory_order_acquire) && mFlushDoneEvent) {
        ResetEvent(mFlushDoneEvent);
        mFlushRequested.store(true, std::memory_order_release);
        const int fps = mRecFps > 0 ? mRecFps : 60;
        const DWORD waitMs = static_cast<DWORD>(std::max(500, (8 * 1000) / fps));
        WaitForSingleObject(mFlushDoneEvent, waitMs);
        mFlushRequested.store(false, std::memory_order_release);
    }

    const bool wasRecording = mRecording.exchange(false, std::memory_order_acq_rel);
    if (!wasRecording && !mFfmpeg.isRunning() && mEncoderThread == nullptr && mD3d12WorkerThread == nullptr) {
        res.ok         = true;
        res.outputPath = mRecOutputPath;
        return res;
    }

    // Synchronize with render thread: no new frames will be submitted once mRenderCs is acquired after mRecording=false.
    {
        ScopedCs lock(&mRenderCs);
        if (mRecBackend != "d3d12") {
            // Any OpenGL/D3D11 readbacks still in flight (renderer stopped presenting) are counted as dropped.
            discardPendingReadbacksLocked();
        }
    }

    // Drain & stop D3D12 readback worker BEFORE stopping encoder thread so all remaining in-flight D3D12 frames
    // are copied into the CPU ring and encoded with zero drops.
    stopD3d12ReadbackThread();

    if (mQueueSpaceEvent) SetEvent(mQueueSpaceEvent);
    const bool encoderExited = stopEncoderThread();
    FfmpegStopResult ffRes   = mFfmpeg.stop(10000);
    if (encoderExited) {
        freeCpuRing();
    }

    res.ok               = ffRes.ok;
    res.outputPath       = ffRes.outputPath;
    res.codecUsed        = ffRes.codecUsed;
    res.framesWritten    = ffRes.framesWritten;
    res.framesCaptured   = mFramesCaptured.load(std::memory_order_acquire);
    res.framesDropped    = mFramesDropped.load(std::memory_order_acquire);
    res.watchdogTriggers = VirtualClock::instance().snapshot().watchdogTriggers;
    res.maxFramesReached = mMaxFramesReached.load(std::memory_order_acquire);
    res.durationSec      = mRecFps > 0 ? static_cast<double>(ffRes.framesWritten) / static_cast<double>(mRecFps) : 0.0;
    res.bytes          = ffRes.bytes;
    res.error          = ffRes.error;
    res.fastStop       = mRecFastStop;
    {
        ScopedCs lock(&mRenderCs);
        res.activePipeline = mActivePipeline;
        res.fallbackReason = mFallbackReason;
        res.telemetry      = telemetrySnapshot();
    }
    if (!res.ok && !res.error.empty()) {
        setLastError(res.error);
    }
    return res;
}

bool DxgiCapture::stepFrames(int count, uint64_t& outSteppedFrames, uint64_t& outFramesCaptured, std::string& outError) {
    ScopedCs ctrlLock(&mControlCs);

    if (count <= 0) count = 1;
    if (count > 600) count = 600;

    const auto snap = VirtualClock::instance().snapshot();
    if (!snap.frameStepMode) {
        outError = "Lockstep frame-step mode is not enabled (call cinema_framestep_mode first)";
        return false;
    }

    // In lockstep fixed-timestep mode, each swap automatically captures + advances by 1/fps.
    // Wait until `count` additional swaps have completed.
    const uint64_t targetStepped = mSteppedFrames.load(std::memory_order_acquire) + static_cast<uint64_t>(count);
    const uint64_t deadlineMs    = VirtualClock::instance().realTick64() + static_cast<uint64_t>(count) * 1000ULL + 2000ULL;

    while (mSteppedFrames.load(std::memory_order_acquire) < targetStepped) {
        const uint64_t nowMs = VirtualClock::instance().realTick64();
        if (nowMs >= deadlineMs) {
            outSteppedFrames  = mSteppedFrames.load(std::memory_order_acquire);
            outFramesCaptured = mFramesCaptured.load(std::memory_order_acquire);
            outError = "Timed out waiting for renderer swap frames in lockstep mode";
            return false;
        }
        WaitForSingleObject(mStepDoneEvent, static_cast<DWORD>(std::min<uint64_t>(100, deadlineMs - nowMs)));
    }

    outSteppedFrames  = mSteppedFrames.load(std::memory_order_acquire);
    outFramesCaptured = mFramesCaptured.load(std::memory_order_acquire);
    return true;
}

void DxgiCapture::setFrameStepMode(bool enabled, double fps, double watchdogMs) {
    ScopedCs ctrlLock(&mControlCs);
    VirtualClock::instance().setFrameStepMode(enabled, fps, watchdogMs);
}

double DxgiCapture::setTimeScale(double scale) {
    ScopedCs ctrlLock(&mControlCs);
    return VirtualClock::instance().setTimeScale(scale);
}

bool DxgiCapture::setCaptureBackend(
    const std::string& backend,
    std::string& outEffectivePreferred,
    std::string& outError
) {
    ScopedCs ctrlLock(&mControlCs);
    if (mRecording.load(std::memory_order_acquire)) {
        outError = "Cannot switch capture backend while recording is active";
        return false;
    }

    bool valid = false;
    std::string norm = normalizePreferredBackend(backend, valid);
    if (!valid) {
        outError = "Invalid capture backend '" + backend + "' (expected auto|d3d12|d3d11|opengl)";
        return false;
    }

    {
        ScopedCs lock(&mRenderCs);
        mPreferredBackend = norm;
    }

    ensureLazyBackendHooks();
    outEffectivePreferred = norm;
    return true;
}

namespace {

struct WindowSearchState {
    DWORD   pid      = 0;
    HWND    bestHwnd = nullptr;
    int64_t bestArea = -1;
};

BOOL CALLBACK enumProcessWindowProc(HWND hwnd, LPARAM lParam) {
    auto* st = reinterpret_cast<WindowSearchState*>(lParam);
    if (!st || !IsWindowVisible(hwnd)) return TRUE;
    DWORD wpid = 0;
    GetWindowThreadProcessId(hwnd, &wpid);
    if (wpid != st->pid) return TRUE;
    if (GetWindow(hwnd, GW_OWNER) != nullptr) return TRUE;
    RECT rc{};
    if (!GetClientRect(hwnd, &rc)) return TRUE;
    const int64_t w = static_cast<int64_t>(rc.right - rc.left);
    const int64_t h = static_cast<int64_t>(rc.bottom - rc.top);
    if (w < 160 || h < 90) return TRUE;
    const int64_t area = w * h;
    if (area > st->bestArea) {
        st->bestArea = area;
        st->bestHwnd = hwnd;
    }
    return TRUE;
}

HWND findCurrentProcessGameWindow(HWND cachedHwnd) {
    if (cachedHwnd && IsWindow(cachedHwnd)) {
        return cachedHwnd;
    }
    WindowSearchState st{};
    st.pid = GetCurrentProcessId();
    EnumWindows(&enumProcessWindowProc, reinterpret_cast<LPARAM>(&st));
    return st.bestHwnd;
}

bool isWindowResponsive(HWND hwnd, UINT timeoutMs) {
    DWORD_PTR res = 0;
    return SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_NORMAL, timeoutMs, &res) != 0;
}

std::string base64EncodeBytes(const uint8_t* data, size_t len) {
    static constexpr char kB64[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    size_t i = 0;
    while (i + 2 < len) {
        const uint32_t n = (static_cast<uint32_t>(data[i]) << 16) |
                           (static_cast<uint32_t>(data[i + 1]) << 8) |
                           static_cast<uint32_t>(data[i + 2]);
        out.push_back(kB64[(n >> 18) & 63]);
        out.push_back(kB64[(n >> 12) & 63]);
        out.push_back(kB64[(n >> 6) & 63]);
        out.push_back(kB64[n & 63]);
        i += 3;
    }
    if (i < len) {
        uint32_t n = static_cast<uint32_t>(data[i]) << 16;
        out.push_back(kB64[(n >> 18) & 63]);
        if (i + 1 < len) {
            n |= static_cast<uint32_t>(data[i + 1]) << 8;
            out.push_back(kB64[(n >> 12) & 63]);
            out.push_back(kB64[(n >> 6) & 63]);
            out.push_back('=');
        } else {
            out.push_back(kB64[(n >> 12) & 63]);
            out.push_back('=');
            out.push_back('=');
        }
    }
    return out;
}

} // namespace

bool DxgiCapture::focusGameWindow(std::string& outError) {
    HWND cachedHwnd = nullptr;
    if (mCsInitialized) {
        ScopedCs lock(&mRenderCs);
        cachedHwnd = mObservedHwnd;
    }
    HWND hwnd = findCurrentProcessGameWindow(cachedHwnd);
    if (!hwnd || !IsWindow(hwnd)) {
        outError = "Game window not found";
        return false;
    }
    if (IsIconic(hwnd)) {
        ShowWindowAsync(hwnd, SW_RESTORE);
    }
    if (!isWindowResponsive(hwnd, 400)) {
        outError = "Game window UI thread is unresponsive";
        return false;
    }
    HWND fg = GetForegroundWindow();
    const DWORD fgTid = fg ? GetWindowThreadProcessId(fg, nullptr) : 0;
    const DWORD targetTid = GetWindowThreadProcessId(hwnd, nullptr);
    const DWORD curTid = GetCurrentThreadId();
    bool attachedFg = false;
    bool attachedTarget = false;
    if (fgTid != 0 && fgTid != curTid) {
        attachedFg = (AttachThreadInput(curTid, fgTid, TRUE) != FALSE);
    }
    if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = (AttachThreadInput(curTid, targetTid, TRUE) != FALSE);
    }
    BringWindowToTop(hwnd);
    const BOOL fgOk = SetForegroundWindow(hwnd);
    if (attachedTarget) AttachThreadInput(curTid, targetTid, FALSE);
    if (attachedFg) AttachThreadInput(curTid, fgTid, FALSE);
    if (!fgOk && GetForegroundWindow() != hwnd) {
        outError = "SetForegroundWindow denied by OS focus policy";
        return false;
    }
    return true;
}

bool DxgiCapture::grabThumbnail(
    int maxWidth,
    int maxHeight,
    std::string& outDataUrl,
    int& outW,
    int& outH,
    std::string& outError
) {
    HWND cachedHwnd = nullptr;
    if (mCsInitialized) {
        ScopedCs lock(&mRenderCs);
        cachedHwnd = mObservedHwnd;
    }
    HWND hwnd = findCurrentProcessGameWindow(cachedHwnd);
    if (!hwnd || !IsWindow(hwnd)) {
        outError = "Game window not found";
        return false;
    }
    if (IsIconic(hwnd)) {
        outError = "Game window is minimized";
        return false;
    }
    if (!isWindowResponsive(hwnd, 500)) {
        outError = "Game window UI thread is busy/unresponsive";
        return false;
    }

    RECT rc{};
    if (!GetClientRect(hwnd, &rc)) {
        outError = "GetClientRect failed";
        return false;
    }
    const int srcW = rc.right - rc.left;
    const int srcH = rc.bottom - rc.top;
    if (srcW < 16 || srcH < 16) {
        outError = "Game window client area is too small";
        return false;
    }

    // Cap at 320x180 so 24-bpp BMP Base64 Data URL stays <= ~231 KB (well below store's 450 KB limit).
    const int capMaxW = std::clamp(maxWidth > 0 ? maxWidth : 240, 64, 320);
    const int capMaxH = std::clamp(maxHeight > 0 ? maxHeight : 135, 36, 180);
    const double scale = std::min(static_cast<double>(capMaxW) / srcW, static_cast<double>(capMaxH) / srcH);
    const int dstW = std::max(16, static_cast<int>(std::lround(srcW * scale)));
    const int dstH = std::max(16, static_cast<int>(std::lround(srcH * scale)));

    HDC wndDc = GetDC(hwnd);
    if (!wndDc) {
        outError = "GetDC failed";
        return false;
    }
    HDC srcDc = CreateCompatibleDC(wndDc);
    HBITMAP srcBmp = CreateCompatibleBitmap(wndDc, srcW, srcH);
    if (!srcDc || !srcBmp) {
        if (srcBmp) DeleteObject(srcBmp);
        if (srcDc) DeleteDC(srcDc);
        ReleaseDC(hwnd, wndDc);
        outError = "Failed to allocate capture bitmap";
        return false;
    }
    HGDIOBJ oldSrc = SelectObject(srcDc, srcBmp);
    // PW_RENDERFULLCONTENT (0x2) + PW_CLIENTONLY (0x1) captures D3D12/D3D11/OpenGL DWM surface cleanly.
    BOOL captured = PrintWindow(hwnd, srcDc, 0x00000003u);
    if (!captured) {
        captured = BitBlt(srcDc, 0, 0, srcW, srcH, wndDc, 0, 0, SRCCOPY);
    }

    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize        = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth       = dstW;
    bmi.bmiHeader.biHeight      = dstH; // standard bottom-up BMP
    bmi.bmiHeader.biPlanes      = 1;
    bmi.bmiHeader.biBitCount    = 24;
    bmi.bmiHeader.biCompression = BI_RGB;

    void* dibBits = nullptr;
    HDC dstDc = CreateCompatibleDC(wndDc);
    HBITMAP dstBmp = dstDc ? CreateDIBSection(dstDc, &bmi, DIB_RGB_COLORS, &dibBits, nullptr, 0) : nullptr;
    bool ok = false;
    if (captured && dstDc && dstBmp && dibBits) {
        HGDIOBJ oldDst = SelectObject(dstDc, dstBmp);
        SetStretchBltMode(dstDc, HALFTONE);
        SetBrushOrgEx(dstDc, 0, 0, nullptr);
        if (StretchBlt(dstDc, 0, 0, dstW, dstH, srcDc, 0, 0, srcW, srcH, SRCCOPY)) {
            GdiFlush();
            const uint32_t rowStride = static_cast<uint32_t>(((dstW * 3) + 3) & ~3);
            const uint32_t imgBytes  = rowStride * static_cast<uint32_t>(dstH);
            const uint32_t fileBytes = 14u + sizeof(BITMAPINFOHEADER) + imgBytes;
            std::vector<uint8_t> bmpFile(fileBytes, 0);
            bmpFile[0] = 'B';
            bmpFile[1] = 'M';
            std::memcpy(&bmpFile[2], &fileBytes, 4);
            const uint32_t pixOff = 14u + sizeof(BITMAPINFOHEADER);
            std::memcpy(&bmpFile[10], &pixOff, 4);
            bmi.bmiHeader.biSizeImage = imgBytes;
            std::memcpy(&bmpFile[14], &bmi.bmiHeader, sizeof(BITMAPINFOHEADER));
            std::memcpy(&bmpFile[pixOff], dibBits, imgBytes);
            outDataUrl = "data:image/bmp;base64," + base64EncodeBytes(bmpFile.data(), bmpFile.size());
            outW = dstW;
            outH = dstH;
            ok = true;
        } else {
            outError = "StretchBlt failed";
        }
        SelectObject(dstDc, oldDst);
    } else if (!captured) {
        outError = "PrintWindow/BitBlt failed";
    } else {
        outError = "CreateDIBSection failed";
    }

    if (dstBmp) DeleteObject(dstBmp);
    if (dstDc) DeleteDC(dstDc);
    SelectObject(srcDc, oldSrc);
    DeleteObject(srcBmp);
    DeleteDC(srcDc);
    ReleaseDC(hwnd, wndDc);
    return ok;
}

CaptureStatus DxgiCapture::status() const {
    const_cast<DxgiCapture*>(this)->ensureLazyBackendHooks();
    VirtualClock::instance().ensureWinmmHook();

    CaptureStatus st{};
    st.pid            = GetCurrentProcessId();
    st.hooksInstalled = mHooksInstalled;

    double recStartRealSec = 0.0;
    int    recFps          = 60;
    if (mCsInitialized) {
        ScopedCs lock(&mRenderCs);
        DXGI_FORMAT effFmt = DXGI_FORMAT_UNKNOWN;
        resolveEffectiveBackendLocked(st.backend, st.width, st.height, effFmt, st.pixelFormat);
        st.preferredBackend = mPreferredBackend;
        st.openglAvailable  = mOpenGlObserved || (mOpenGlHooksInstalled && GetModuleHandleW(L"opengl32.dll") != nullptr);
        st.d3d11Available   = mD3d11Observed  || (mDxgiHooksInstalled   && GetModuleHandleW(L"d3d11.dll")    != nullptr);
        st.d3d12Available   = mD3d12Observed  || (mD3d12HooksInstalled  && GetModuleHandleW(L"d3d12.dll")    != nullptr);
        st.outputWidth      = mRecOutWidth > 0 ? mRecOutWidth : ((st.width + 1) & ~1);
        st.outputHeight     = mRecOutHeight > 0 ? mRecOutHeight : ((st.height + 1) & ~1);
        st.outputPath       = mRecOutputPath;
        st.maxFrames        = mMaxFrames;
        st.capturePipeline  = mRequestedPipeline;
        st.activePipeline   = mActivePipeline;
        st.fallbackReason   = mFallbackReason;
        st.fastStop         = mRecFastStop;
        st.zeroDrop         = mRecZeroDrop;
        st.letterboxAspect  = mRecLetterbox;
        st.telemetry        = telemetrySnapshot();
        recStartRealSec     = mRecStartRealSec;
        recFps              = mRecFps;
        if (mActivePipeline == "nvenc_zerocopy") {
            st.framesWritten = mNvenc ? mNvenc->framesWritten() : mZcFinalFramesWritten;
            st.framesDropped = mNvenc ? mNvenc->framesDropped() : mZcFinalDropped;
            st.codec         = mRecFfCfg.codec;
        } else {
            st.framesWritten = mFfmpeg.framesWritten();
            st.codec         = mFfmpeg.activeCodec();
        }
    }

    int zcProbe = -1;
    AcquireSRWLockShared(&mMetaLock);
    zcProbe = mZeroCopyProbe;
    ReleaseSRWLockShared(&mMetaLock);
    if (zcProbe < 0) {
        std::string probeReason;
        const int probed = NvencEncoder::probeAvailable(probeReason) ? 1 : 0;
        AcquireSRWLockExclusive(&mMetaLock);
        if (mZeroCopyProbe < 0) {
            mZeroCopyProbe       = probed;
            mZeroCopyProbeReason = std::move(probeReason);
        }
        zcProbe = mZeroCopyProbe;
        ReleaseSRWLockExclusive(&mMetaLock);
    }
    st.zeroCopyAvailable = (zcProbe == 1);

    st.recording        = mRecording.load(std::memory_order_acquire);
    st.framesCaptured   = mFramesCaptured.load(std::memory_order_acquire);
    st.framesDropped   += mFramesDropped.load(std::memory_order_acquire);
    st.steppedFrames    = mSteppedFrames.load(std::memory_order_acquire);
    st.maxFramesReached = mMaxFramesReached.load(std::memory_order_acquire);
    st.queueSlots       = mCpuRingSlots.load(std::memory_order_acquire);

    const auto clk      = VirtualClock::instance().snapshot();
    st.timeScale        = clk.timeScale;
    st.frameStepMode    = clk.frameStepMode;
    st.watchdogMs       = clk.watchdogMs;
    st.watchdogTriggers = clk.watchdogTriggers;

    if (st.recording) {
        st.elapsedSec = std::max(0.0, VirtualClock::instance().realTimeSec() - recStartRealSec);
    } else if (recFps > 0 && st.framesWritten > 0) {
        st.elapsedSec = static_cast<double>(st.framesWritten) / static_cast<double>(recFps);
    }

    AcquireSRWLockShared(&mMetaLock);
    st.lastError = mLastError;
    ReleaseSRWLockShared(&mMetaLock);
    return st;
}

} // namespace nemc_cinema::hook
