#include "injector.hpp"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>

#include <cwctype>
#include <filesystem>

namespace nemc_cinema::mcdk_plugin {

namespace {

bool equalsIgnoreCase(const std::wstring& a, const std::wstring& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (std::towlower(a[i]) != std::towlower(b[i])) return false;
    }
    return true;
}

} // namespace

std::wstring getCurrentModuleDirectory() {
    HMODULE mod = nullptr;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(&getCurrentModuleDirectory),
            &mod
        ) ||
        !mod) {
        return {};
    }

    std::wstring path(MAX_PATH, L'\0');
    while (true) {
        DWORD len = GetModuleFileNameW(mod, path.data(), static_cast<DWORD>(path.size()));
        if (len == 0) return {};
        if (len < path.size() - 1) {
            path.resize(len);
            break;
        }
        path.resize(path.size() * 2);
    }

    std::filesystem::path p(path);
    return p.parent_path().wstring();
}

bool isModuleLoadedInProcess(uint32_t pid, const std::wstring& moduleName) {
    if (pid == 0 || moduleName.empty()) return false;

    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if (snap == INVALID_HANDLE_VALUE) {
        return false;
    }

    MODULEENTRY32W me{};
    me.dwSize = sizeof(me);
    bool found = false;
    if (Module32FirstW(snap, &me)) {
        do {
            if (equalsIgnoreCase(me.szModule, moduleName)) {
                found = true;
                break;
            }
        } while (Module32NextW(snap, &me));
    }

    CloseHandle(snap);
    return found;
}

bool injectDllIntoProcess(uint32_t pid, const std::wstring& dllPath, std::string& outError) {
    if (pid == 0) {
        outError = "Invalid target PID (0)";
        return false;
    }

    const DWORD attrs = GetFileAttributesW(dllPath.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY)) {
        outError = "Hook DLL file not found on disk";
        return false;
    }

    const std::wstring baseName = std::filesystem::path(dllPath).filename().wstring();
    if (isModuleLoadedInProcess(pid, baseName)) {
        return true;
    }

    HANDLE hProcess = OpenProcess(
        PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ,
        FALSE,
        pid
    );
    if (!hProcess) {
        outError = "OpenProcess(" + std::to_string(pid) + ") failed (err=" + std::to_string(GetLastError()) + ")";
        return false;
    }

    const size_t byteSize = (dllPath.size() + 1) * sizeof(wchar_t);
    LPVOID remoteMem = VirtualAllocEx(hProcess, nullptr, byteSize, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remoteMem) {
        const DWORD err = GetLastError();
        CloseHandle(hProcess);
        outError = "VirtualAllocEx failed (err=" + std::to_string(err) + ")";
        return false;
    }

    SIZE_T written = 0;
    if (!WriteProcessMemory(hProcess, remoteMem, dllPath.c_str(), byteSize, &written) || written != byteSize) {
        const DWORD err = GetLastError();
        VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
        CloseHandle(hProcess);
        outError = "WriteProcessMemory failed (err=" + std::to_string(err) + ")";
        return false;
    }

    HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
    auto loadLibraryW = reinterpret_cast<LPTHREAD_START_ROUTINE>(
        k32 ? GetProcAddress(k32, "LoadLibraryW") : nullptr
    );
    if (!loadLibraryW) {
        VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
        CloseHandle(hProcess);
        outError = "Failed to resolve kernel32!LoadLibraryW";
        return false;
    }

    HANDLE hThread = CreateRemoteThread(hProcess, nullptr, 0, loadLibraryW, remoteMem, 0, nullptr);
    if (!hThread) {
        const DWORD err = GetLastError();
        VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
        CloseHandle(hProcess);
        outError = "CreateRemoteThread(LoadLibraryW) failed (err=" + std::to_string(err) + ")";
        return false;
    }

    DWORD waitRes = WaitForSingleObject(hThread, 10000);
    DWORD exitCode = 0;
    if (waitRes == WAIT_OBJECT_0) {
        GetExitCodeThread(hThread, &exitCode);
    }

    CloseHandle(hThread);
    if (waitRes == WAIT_OBJECT_0) {
        VirtualFreeEx(hProcess, remoteMem, 0, MEM_RELEASE);
    }
    CloseHandle(hProcess);

    if (waitRes != WAIT_OBJECT_0) {
        outError = "Timed out waiting for remote LoadLibraryW thread";
        return false;
    }

    // Confirm loaded via module snapshot (handles 64-bit HMODULE whose low 32 bits could theoretically be 0).
    if (exitCode == 0 && !isModuleLoadedInProcess(pid, baseName)) {
        outError = "Remote LoadLibraryW returned NULL (hook DLL failed to load)";
        return false;
    }
    return true;
}

} // namespace nemc_cinema::mcdk_plugin
