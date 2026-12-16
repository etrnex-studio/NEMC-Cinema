#pragma once

#include <cstdint>
#include <string>

namespace nemc_cinema::mcdk_plugin {

// Returns the absolute directory containing the current DLL (with no trailing slash).
std::wstring getCurrentModuleDirectory();

// Checks whether a module with basename `moduleName` (case-insensitive) is already loaded in `pid`.
bool isModuleLoadedInProcess(uint32_t pid, const std::wstring& moduleName);

// Injects `dllPath` into process `pid` via OpenProcess + VirtualAllocEx + WriteProcessMemory + CreateRemoteThread(LoadLibraryW).
// Returns true if already loaded or successfully injected; populates `outError` on failure.
bool injectDllIntoProcess(uint32_t pid, const std::wstring& dllPath, std::string& outError);

} // namespace nemc_cinema::mcdk_plugin
