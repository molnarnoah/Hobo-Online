// Nintendo 3DS platform layer: the system HTTP service (httpc) and libctru threads.
// The 3DS TLS stack is old: certificate checks are relaxed and the server address can fall back to plain
// http:// (set base_url in sdmc:/3ds/hobo_online.cfg) if a network can't negotiate HTTPS with it.
#include "hobo_online.h"
#include <3ds.h>
#include <cstring>

namespace hobo_online { namespace platform {
static bool g_httpcUp = false;
HttpResult request(const std::string& method, const std::string& url, const std::string& body, const std::string& bearer) {
    HttpResult r;
    if (!g_httpcUp) { if (R_FAILED(httpcInit(0))) { r.error = "The 3DS network service is unavailable."; return r; } g_httpcUp = true; }
    httpcContext ctx;
    HTTPC_RequestMethod m = method == "POST" ? HTTPC_METHOD_POST : HTTPC_METHOD_GET;
    if (R_FAILED(httpcOpenContext(&ctx, m, url.c_str(), 1))) { r.error = "Can't open a connection."; return r; }
    httpcSetSSLOpt(&ctx, SSLCOPT_DisableVerify);
    httpcSetKeepAlive(&ctx, HTTPC_KEEPALIVE_DISABLED);
    httpcAddRequestHeaderField(&ctx, "User-Agent", "HoboOnline-3DS/0.1");
    httpcAddRequestHeaderField(&ctx, "Content-Type", "application/json");
    if (!bearer.empty()) httpcAddRequestHeaderField(&ctx, "Authorization", ("Bearer " + bearer).c_str());
    if (m == HTTPC_METHOD_POST) httpcAddPostDataRaw(&ctx, (const u32*)body.data(), body.size());
    Result res = httpcBeginRequest(&ctx);
    u32 code = 0;
    if (R_SUCCEEDED(res)) res = httpcGetResponseStatusCodeTimeout(&ctx, &code, 10ull * 1000 * 1000 * 1000);
    if (R_FAILED(res)) { httpcCloseContext(&ctx); r.error = "Can't reach the Hobo Online server (" + std::to_string((unsigned long)res) + ")."; return r; }
    r.status = (int)code;
    char buf[2048]; u32 got = 0;
    do {
        got = 0;
        res = httpcDownloadData(&ctx, (u8*)buf, sizeof buf, &got);
        r.body.append(buf, got);
    } while (res == (Result)HTTPC_RESULTCODE_DOWNLOADPENDING);
    httpcCloseContext(&ctx);
    return r;
}
struct ThreadArg { void (*fn)(void*); void* arg; };
static void threadMain(void* p) { ThreadArg a = *(ThreadArg*)p; delete (ThreadArg*)p; a.fn(a.arg); }
void* startThread(void (*fn)(void*), void* arg) {
    s32 prio = 0x30; svcGetThreadPriority(&prio, CUR_THREAD_HANDLE);
    // the network thread waits on the network most of the time: run it on the system core, below the game
    Thread t = threadCreate(threadMain, new ThreadArg{fn, arg}, 64 * 1024, prio + 1, 1, false);
    if (!t) t = threadCreate(threadMain, new ThreadArg{fn, arg}, 64 * 1024, prio + 1, -2, false);
    return t;
}
void joinThread(void* h) { threadJoin((Thread)h, U64_MAX); threadFree((Thread)h); }
void* newMutex() { auto* l = new LightLock; LightLock_Init(l); return l; }
void lock(void* m) { LightLock_Lock((LightLock*)m); }
void unlock(void* m) { LightLock_Unlock((LightLock*)m); }
void freeMutex(void* m) { delete (LightLock*)m; }
void sleepMs(int ms) { svcSleepThread((s64)ms * 1000000); }
uint64_t nowMs() { return osGetTime(); }
}}  // namespace
