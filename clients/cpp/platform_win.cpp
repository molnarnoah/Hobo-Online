// Windows platform layer: WinHTTP (HTTPS, system certificate store), Win32 threads.
#include "hobo_online.h"
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winhttp.h>

namespace hobo_online { namespace platform {
static std::wstring widen(const std::string& s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    std::wstring w(n, 0); MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n); return w;
}
HttpResult request(const std::string& method, const std::string& url, const std::string& body, const std::string& bearer) {
    HttpResult r;
    std::wstring wurl = widen(url);
    URL_COMPONENTS uc{}; uc.dwStructSize = sizeof uc;
    wchar_t host[256], path[2048];
    uc.lpszHostName = host; uc.dwHostNameLength = 256; uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;
    wchar_t extra[2048]; uc.lpszExtraInfo = extra; uc.dwExtraInfoLength = 2048;
    if (!WinHttpCrackUrl(wurl.c_str(), 0, 0, &uc)) { r.error = "bad URL"; return r; }
    std::wstring fullPath = std::wstring(path, uc.dwUrlPathLength) + std::wstring(extra, uc.dwExtraInfoLength);
    HINTERNET ses = WinHttpOpen(L"HoboOnline/0.1", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!ses) ses = WinHttpOpen(L"HoboOnline/0.1", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!ses) { r.error = "WinHTTP unavailable"; return r; }
    WinHttpSetTimeouts(ses, 5000, 5000, 10000, 10000);
    HINTERNET con = WinHttpConnect(ses, std::wstring(host, uc.dwHostNameLength).c_str(), uc.nPort, 0);
    HINTERNET req = con ? WinHttpOpenRequest(con, widen(method).c_str(), fullPath.c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                             uc.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0) : nullptr;
    if (req) {
        std::wstring hdr = L"Content-Type: application/json\r\n";
        if (!bearer.empty()) hdr += L"Authorization: Bearer " + widen(bearer) + L"\r\n";
        if (WinHttpSendRequest(req, hdr.c_str(), (DWORD)-1, (LPVOID)body.data(), (DWORD)body.size(), (DWORD)body.size(), 0) && WinHttpReceiveResponse(req, nullptr)) {
            DWORD code = 0, sz = sizeof code;
            WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &code, &sz, WINHTTP_NO_HEADER_INDEX);
            r.status = (int)code;
            DWORD avail = 0;
            while (WinHttpQueryDataAvailable(req, &avail) && avail) {
                std::string chunk(avail, 0); DWORD got = 0;
                if (!WinHttpReadData(req, chunk.data(), avail, &got) || !got) break;
                r.body.append(chunk.data(), got);
            }
        } else r.error = "Can't reach the Hobo Online server (error " + std::to_string(GetLastError()) + ")";
    } else r.error = "Can't reach the Hobo Online server";
    if (req) WinHttpCloseHandle(req);
    if (con) WinHttpCloseHandle(con);
    WinHttpCloseHandle(ses);
    return r;
}
struct ThreadArg { void (*fn)(void*); void* arg; };
static DWORD WINAPI threadMain(LPVOID p) { ThreadArg a = *(ThreadArg*)p; delete (ThreadArg*)p; a.fn(a.arg); return 0; }
void* startThread(void (*fn)(void*), void* arg) { return CreateThread(nullptr, 0, threadMain, new ThreadArg{fn, arg}, 0, nullptr); }
void joinThread(void* h) { WaitForSingleObject((HANDLE)h, INFINITE); CloseHandle((HANDLE)h); }
void* newMutex() { auto* cs = new CRITICAL_SECTION; InitializeCriticalSection(cs); return cs; }
void lock(void* m) { EnterCriticalSection((CRITICAL_SECTION*)m); }
void unlock(void* m) { LeaveCriticalSection((CRITICAL_SECTION*)m); }
void freeMutex(void* m) { DeleteCriticalSection((CRITICAL_SECTION*)m); delete (CRITICAL_SECTION*)m; }
void sleepMs(int ms) { Sleep(ms); }
uint64_t nowMs() { return GetTickCount64(); }
}}  // namespace
