// Host platform layer for tests: plain HTTP over sockets (no TLS), pthreads.
#include "hobo_online.h"
#include <arpa/inet.h>
#include <netdb.h>
#include <pthread.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include <cstring>

namespace hobo_online { namespace platform {
HttpResult request(const std::string& method, const std::string& url, const std::string& body, const std::string& bearer) {
    HttpResult r;
    if (url.compare(0, 7, "http://") != 0) { r.error = "The test build only speaks plain http://"; return r; }
    std::string rest = url.substr(7), host = rest.substr(0, rest.find('/')), path = rest.substr(host.size());
    std::string port = "80"; size_t c = host.find(':'); if (c != std::string::npos) { port = host.substr(c + 1); host = host.substr(0, c); }
    addrinfo hints{}, *ai = nullptr; hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(host.c_str(), port.c_str(), &hints, &ai) || !ai) { r.error = "DNS failed"; return r; }
    int s = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (s < 0 || connect(s, ai->ai_addr, ai->ai_addrlen)) { freeaddrinfo(ai); if (s >= 0) close(s); r.error = "connect failed"; return r; }
    freeaddrinfo(ai);
    std::string req = method + " " + (path.empty() ? "/" : path) + " HTTP/1.0\r\nHost: " + host + "\r\nContent-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) + "\r\n";
    if (!bearer.empty()) req += "Authorization: Bearer " + bearer + "\r\n";
    req += "\r\n" + body;
    send(s, req.data(), req.size(), 0);
    std::string resp; char buf[4096]; ssize_t n;
    while ((n = recv(s, buf, sizeof buf, 0)) > 0) resp.append(buf, n);
    close(s);
    size_t sp = resp.find(' '), he = resp.find("\r\n\r\n");
    if (sp == std::string::npos || he == std::string::npos) { r.error = "bad response"; return r; }
    r.status = atoi(resp.c_str() + sp + 1);
    r.body = resp.substr(he + 4);
    return r;
}
void* startThread(void (*fn)(void*), void* arg) {
    auto* t = new pthread_t;
    struct A { void (*fn)(void*); void* arg; };
    auto* a = new A{fn, arg};
    pthread_create(t, nullptr, [](void* p) -> void* { A* a = (A*)p; a->fn(a->arg); delete a; return nullptr; }, a);
    return t;
}
void joinThread(void* h) { pthread_join(*(pthread_t*)h, nullptr); delete (pthread_t*)h; }
void* newMutex() { auto* m = new pthread_mutex_t; pthread_mutex_init(m, nullptr); return m; }
void lock(void* m) { pthread_mutex_lock((pthread_mutex_t*)m); }
void unlock(void* m) { pthread_mutex_unlock((pthread_mutex_t*)m); }
void freeMutex(void* m) { pthread_mutex_destroy((pthread_mutex_t*)m); delete (pthread_mutex_t*)m; }
void sleepMs(int ms) { usleep(ms * 1000); }
uint64_t nowMs() { timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000; }
}}  // namespace
