#include "hobo_online.h"
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace hobo_online {

// ================================================================== JSON
static const Json kNull;
const Json& Json::operator[](const char* k) const { if (type != Obj) return kNull; auto it = o.find(k); return it == o.end() ? kNull : it->second; }
const Json& Json::operator[](size_t i) const { return type == Arr && i < a.size() ? a[i] : kNull; }

namespace {
struct Parser {
    const char* p; const char* e; bool ok = true;
    void ws() { while (p < e && (*p == ' ' || *p == '\n' || *p == '\r' || *p == '\t')) p++; }
    bool lit(const char* s) { size_t n = strlen(s); if ((size_t)(e - p) >= n && !memcmp(p, s, n)) { p += n; return true; } return false; }
    static void utf8(std::string& out, unsigned cp) {
        if (cp < 0x80) out += (char)cp;
        else if (cp < 0x800) { out += (char)(0xC0 | (cp >> 6)); out += (char)(0x80 | (cp & 0x3F)); }
        else if (cp < 0x10000) { out += (char)(0xE0 | (cp >> 12)); out += (char)(0x80 | ((cp >> 6) & 0x3F)); out += (char)(0x80 | (cp & 0x3F)); }
        else { out += (char)(0xF0 | (cp >> 18)); out += (char)(0x80 | ((cp >> 12) & 0x3F)); out += (char)(0x80 | ((cp >> 6) & 0x3F)); out += (char)(0x80 | (cp & 0x3F)); }
    }
    unsigned hex4() { unsigned v = 0; for (int i = 0; i < 4; i++) { if (p >= e) { ok = false; return 0; } char c = *p++; v <<= 4; if (c >= '0' && c <= '9') v |= c - '0'; else if (c >= 'a' && c <= 'f') v |= c - 'a' + 10; else if (c >= 'A' && c <= 'F') v |= c - 'A' + 10; else ok = false; } return v; }
    std::string string() {
        std::string out; p++;
        while (p < e && *p != '"') {
            if (*p == '\\') {
                p++; if (p >= e) break;
                char c = *p++;
                switch (c) {
                    case 'n': out += '\n'; break; case 't': out += '\t'; break; case 'r': out += '\r'; break;
                    case 'b': out += '\b'; break; case 'f': out += '\f'; break;
                    case 'u': { unsigned cp = hex4(); if (cp >= 0xD800 && cp < 0xDC00 && p + 1 < e && p[0] == '\\' && p[1] == 'u') { p += 2; unsigned lo = hex4(); cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); } utf8(out, cp); break; }
                    default: out += c;
                }
            } else out += *p++;
        }
        if (p < e) p++; else ok = false;
        return out;
    }
    Json value(int depth) {
        Json j; ws();
        if (p >= e || depth > 64) { ok = false; return j; }
        char c = *p;
        if (c == '{') {
            j.type = Json::Obj; p++; ws();
            if (p < e && *p == '}') { p++; return j; }
            while (ok && p < e) {
                ws(); if (p >= e || *p != '"') { ok = false; break; }
                std::string k = string(); ws();
                if (p >= e || *p != ':') { ok = false; break; }
                p++; j.o[k] = value(depth + 1); ws();
                if (p < e && *p == ',') { p++; continue; }
                if (p < e && *p == '}') { p++; break; }
                ok = false;
            }
        } else if (c == '[') {
            j.type = Json::Arr; p++; ws();
            if (p < e && *p == ']') { p++; return j; }
            while (ok && p < e) {
                j.a.push_back(value(depth + 1)); ws();
                if (p < e && *p == ',') { p++; continue; }
                if (p < e && *p == ']') { p++; break; }
                ok = false;
            }
        } else if (c == '"') { j.type = Json::Str; j.s = string(); }
        else if (lit("true")) { j.type = Json::Bool; j.b = true; }
        else if (lit("false")) { j.type = Json::Bool; }
        else if (lit("null")) {}
        else { char* end = nullptr; std::string tmp(p, std::min<size_t>(e - p, 64)); double v = strtod(tmp.c_str(), &end); if (end == tmp.c_str()) ok = false; else { j.type = Json::Num; j.n = v; p += end - tmp.c_str(); } }
        return j;
    }
};
void dumpStr(std::string& out, const std::string& s) {
    out += '"';
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break; case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break; case '\r': out += "\\r"; break; case '\t': out += "\\t"; break;
            default: if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); out += b; } else out += (char)c;
        }
    }
    out += '"';
}
void dumpTo(std::string& out, const Json& j) {
    switch (j.type) {
        case Json::Null: out += "null"; break;
        case Json::Bool: out += j.b ? "true" : "false"; break;
        case Json::Num: { char b[32]; if (std::floor(j.n) == j.n && std::fabs(j.n) < 9e15) snprintf(b, sizeof b, "%lld", (long long)j.n); else snprintf(b, sizeof b, "%.17g", j.n); out += b; break; }
        case Json::Str: dumpStr(out, j.s); break;
        case Json::Arr: out += '['; for (size_t i = 0; i < j.a.size(); i++) { if (i) out += ','; dumpTo(out, j.a[i]); } out += ']'; break;
        case Json::Obj: { out += '{'; bool first = true; for (auto& [k, v] : j.o) { if (!first) out += ','; first = false; dumpStr(out, k); out += ':'; dumpTo(out, v); } out += '}'; break; }
    }
}
}  // namespace

Json Json::parse(const std::string& text, bool* ok) {
    Parser ps{text.data(), text.data() + text.size()};
    Json j = ps.value(0); ps.ws();
    if (ps.p != ps.e) ps.ok = false;
    if (ok) *ok = ps.ok;
    return ps.ok ? j : Json();
}
std::string Json::dump() const { std::string s; dumpTo(s, *this); return s; }

// ================================================================== config
bool loadConfig(const std::string& path, Config& c) {
    FILE* f = fopen(path.c_str(), "r");
    if (!f) return false;
    char line[512];
    while (fgets(line, sizeof line, f)) {
        std::string l(line);
        while (!l.empty() && (l.back() == '\n' || l.back() == '\r' || l.back() == ' ')) l.pop_back();
        size_t eq = l.find('=');
        if (l.empty() || l[0] == '#' || eq == std::string::npos) continue;
        auto trim = [](std::string s) { size_t a = s.find_first_not_of(" \t"), b = s.find_last_not_of(" \t"); return a == std::string::npos ? std::string() : s.substr(a, b - a + 1); };
        std::string k = trim(l.substr(0, eq)), v = trim(l.substr(eq + 1));
        if (k == "base_url") c.baseUrl = v;
        else if (k == "username") c.username = v;
        else if (k == "token") c.token = v;
    }
    fclose(f);
    return true;
}
bool saveConfig(const std::string& path, const Config& c) {
    FILE* f = fopen(path.c_str(), "w");
    if (!f) return false;
    fprintf(f, "# Hobo Online. Delete this file to sign out.\nbase_url = %s\nusername = %s\ntoken = %s\n", c.baseUrl.c_str(), c.username.c_str(), c.token.c_str());
    fclose(f);
    return true;
}

// ================================================================== client
Client::Client(Config cfg) : cfg_(std::move(cfg)) {
    mutex_ = platform::newMutex();
    thread_ = platform::startThread(&Client::workerMain, this);
}
Client::~Client() {
    quit_ = true;
    if (thread_) platform::joinThread(thread_);
    platform::freeMutex(mutex_);
}
void Client::workerMain(void* self) {
    Client& c = *(Client*)self;
    while (!c.quit_) {
        std::shared_ptr<Job> job;
        platform::lock(c.mutex_);
        if (!c.pending_.empty()) { job = c.pending_.front(); c.pending_.erase(c.pending_.begin()); }
        std::string base = c.cfg_.baseUrl, token = c.cfg_.token;
        platform::unlock(c.mutex_);
        if (!job) { platform::sleepMs(8); continue; }
        HttpResult r = platform::request(job->method, base + job->path, job->body, token);
        Reply& rep = job->reply;
        rep.status = r.status;
        if (r.status == 0) { rep.error = "offline"; rep.message = r.error.empty() ? "Can't reach the Hobo Online server." : r.error; }
        else {
            bool ok = false; rep.body = Json::parse(r.body, &ok);
            rep.ok = ok && rep.body["ok"].truthy();
            rep.error = rep.body["error"].str(ok ? "" : "bad_reply");
            rep.message = rep.body["message"].str();
            if (!rep.ok && rep.message.empty()) rep.message = "The server said: " + (rep.error.empty() ? std::to_string(r.status) : rep.error);
        }
        platform::lock(c.mutex_);
        c.done_.push_back(job);
        platform::unlock(c.mutex_);
    }
}
void Client::call(const std::string& method, const std::string& path, const Json& body, Callback cb) {
    auto j = std::make_shared<Job>();
    j->method = method; j->path = path; j->body = method == "GET" ? std::string() : body.dump(); j->cb = std::move(cb);
    platform::lock(mutex_); pending_.push_back(j); platform::unlock(mutex_);
}
void Client::poll() {
    std::vector<std::shared_ptr<Job>> done;
    platform::lock(mutex_); done.swap(done_); platform::unlock(mutex_);
    for (auto& j : done) if (j->cb) j->cb(j->reply);
}
static std::string esc(const std::string& s) {   // URL path / query component
    std::string o; char b[4];
    for (unsigned char c : s) { if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') o += (char)c; else { snprintf(b, sizeof b, "%%%02X", c); o += b; } }
    return o;
}

void Client::health(Callback cb) { call("GET", "/health", Json(), std::move(cb)); }
void Client::registerAccount(const std::string& user, const std::string& pass, Callback cb) {
    Json b = Json::object().set("username", Json::of(user)).set("password", Json::of(pass)).set("platform", Json::of(cfg_.platform));
    call("POST", "/v1/auth/register", b, [this, user, cb](const Reply& r) {
        if (r.ok) { platform::lock(mutex_); cfg_.token = r.body["token"].str(); cfg_.username = r.body["user"]["username"].str(user); platform::unlock(mutex_); }
        if (cb) cb(r);
    });
}
void Client::login(const std::string& user, const std::string& pass, Callback cb) {
    Json b = Json::object().set("username", Json::of(user)).set("password", Json::of(pass)).set("platform", Json::of(cfg_.platform));
    call("POST", "/v1/auth/login", b, [this, user, cb](const Reply& r) {
        if (r.ok) { platform::lock(mutex_); cfg_.token = r.body["token"].str(); cfg_.username = r.body["user"]["username"].str(user); platform::unlock(mutex_); }
        if (cb) cb(r);
    });
}
void Client::logout(Callback cb) {
    call("POST", "/v1/auth/logout", Json::object(), [this, cb](const Reply& r) {
        platform::lock(mutex_); cfg_.token.clear(); platform::unlock(mutex_);
        if (cb) cb(r);
    });
}
void Client::startRun(const std::string& game, const std::string& difficulty, const std::string& category, const std::string& roomCode, Callback cb) {
    Json b = Json::object().set("game", Json::of(game)).set("difficulty", Json::of(difficulty)).set("category", Json::of(category))
        .set("platform", Json::of(cfg_.platform)).set("client_version", Json::of(cfg_.clientVersion));
    if (!roomCode.empty()) b.set("room_code", Json::of(roomCode));
    call("POST", "/v1/runs/start", b, std::move(cb));
}
void Client::finishRun(const std::string& runId, long long timeMs, const std::vector<long long>& splitsMs, Callback cb) {
    Json sp = Json::array(); for (long long s : splitsMs) sp.push(Json::of(s));
    call("POST", "/v1/runs/" + esc(runId) + "/finish", Json::object().set("time_ms", Json::of(timeMs)).set("splits", sp), std::move(cb));
}
void Client::abandonRun(const std::string& runId, Callback cb) { call("POST", "/v1/runs/" + esc(runId) + "/abandon", Json::object(), std::move(cb)); }
void Client::leaderboard(const std::string& game, const std::string& difficulty, const std::string& category, int limit, Callback cb) {
    call("GET", "/v1/leaderboards/" + esc(game) + "?difficulty=" + esc(difficulty) + "&category=" + esc(category) + "&limit=" + std::to_string(limit), Json(), std::move(cb));
}
void Client::listRooms(const std::string& game, Callback cb) { call("GET", "/v1/coop/rooms?game=" + esc(game), Json(), std::move(cb)); }
void Client::createRoom(const std::string& game, const std::string& difficulty, int checkpoint, int inputDelay, Callback cb) {
    call("POST", "/v1/coop/rooms", Json::object().set("game", Json::of(game)).set("difficulty", Json::of(difficulty)).set("checkpoint", Json::of(checkpoint))
        .set("input_delay", Json::of(inputDelay)).set("platform", Json::of(cfg_.platform)), std::move(cb));
}
void Client::joinRoom(const std::string& code, Callback cb) { call("POST", "/v1/coop/rooms/" + esc(code) + "/join", Json::object().set("platform", Json::of(cfg_.platform)), std::move(cb)); }
void Client::roomState(const std::string& code, Callback cb) { call("GET", "/v1/coop/rooms/" + esc(code), Json(), std::move(cb)); }
void Client::setReady(const std::string& code, bool ready, Callback cb) { call("POST", "/v1/coop/rooms/" + esc(code) + "/ready", Json::object().set("ready", Json::of(ready)), std::move(cb)); }
void Client::startRoom(const std::string& code, Callback cb) { call("POST", "/v1/coop/rooms/" + esc(code) + "/start", Json::object(), std::move(cb)); }
void Client::leaveRoom(const std::string& code, Callback cb) { call("POST", "/v1/coop/rooms/" + esc(code) + "/leave", Json::object(), std::move(cb)); }
void Client::pushInputs(const std::string& code, int fromTick, const std::vector<uint32_t>& bits, Callback cb) {
    Json a = Json::array(); for (uint32_t v : bits) a.push(Json::of((double)v));
    call("POST", "/v1/coop/rooms/" + esc(code) + "/inputs", Json::object().set("from_tick", Json::of(fromTick)).set("bits", a), std::move(cb));
}
void Client::pullInputs(const std::string& code, int sinceTick, Callback cb) {
    call("GET", "/v1/coop/rooms/" + esc(code) + "/inputs?since=" + std::to_string(sinceTick), Json(), std::move(cb));
}

// ================================================================== speedrun timer
static const char* diffName(int d) { return d < 0 ? "easy" : d > 0 ? "hard" : "normal"; }
long long SpeedrunTimer::elapsedMs() const {
    if (!running_) return 0;
    uint64_t t = paused_ ? pausedAt_ : platform::nowMs();
    return (long long)(t - startMs_ - pausedTotal_);
}
void SpeedrunTimer::pause(bool p) {
    if (!running_ || p == paused_) return;
    if (p) pausedAt_ = platform::nowMs(); else pausedTotal_ += platform::nowMs() - pausedAt_;
    paused_ = p;
}
void SpeedrunTimer::update(const GameState& s) {
    if (!client_.signedIn()) return;
    if (s.newGame && s.checkpoint == 0) {
        if (running_ && !runId_.empty()) client_.abandonRun(runId_, nullptr);
        running_ = true; paused_ = false; startMs_ = platform::nowMs(); pausedTotal_ = 0;
        splits_.clear(); lastCheckpoint_ = 0; difficulty_ = diffName(s.difficulty); runId_.clear();
        lastResult = "Speedrun started";
        client_.startRun(game_, difficulty_, category, roomCode, [this](const Reply& r) {
            if (r.ok) runId_ = r.body["run"]["id"].str();
            else { lastResult = "Speedrun not recorded: " + r.message; running_ = false; }
        });
        return;
    }
    if (!running_) return;
    if (s.checkpoint > lastCheckpoint_) { splits_.push_back(elapsedMs()); lastCheckpoint_ = s.checkpoint; }
    else if (s.checkpoint < lastCheckpoint_) { running_ = false; lastResult = "Speedrun ended (restarted from an earlier checkpoint)"; if (!runId_.empty()) client_.abandonRun(runId_, nullptr); return; }
    if (s.ending) {
        long long t = elapsedMs();
        running_ = false;
        if (runId_.empty()) { lastResult = "Speedrun not recorded (no connection when it started)"; return; }
        std::vector<long long> sp = splits_;
        client_.finishRun(runId_, t, sp, [this, t](const Reply& r) {
            char b[96]; snprintf(b, sizeof b, "%lld:%02lld.%03lld", t / 60000, (t / 1000) % 60, t % 1000);
            if (r.ok) lastResult = std::string("Run submitted: ") + b + "  rank " + std::to_string(r.body["rank"].i64()) + (r.body["personal_best"].truthy() ? "  (personal best!)" : "");
            else lastResult = std::string("Run ") + b + " not accepted: " + r.body["reason"].str(r.message);
        });
    }
}

// ================================================================== co-op lockstep
void CoopSession::sendLocal(uint32_t bits) {
    if (nextSend_ == 0) {   // the first delay ticks carry no input
        for (int t = 0; t < delay_; t++) { inputs_[t][slot_] = 0; outbox_.push_back(0); }
        nextSend_ = delay_;
    }
    inputs_[nextSend_][slot_] = bits;
    outbox_.push_back(bits);
    nextSend_++;
}
bool CoopSession::ready(int tick) const {
    auto it = inputs_.find(tick);
    return it != inputs_.end() && (int)it->second.size() >= players;
}
uint32_t CoopSession::input(int tick, int slot) const {
    auto it = inputs_.find(tick);
    if (it == inputs_.end()) return 0;
    auto s = it->second.find(slot);
    return s == it->second.end() ? 0 : s->second;
}
void CoopSession::pump() {
    if (!sending_ && !outbox_.empty()) {
        std::vector<uint32_t> batch(outbox_.begin(), outbox_.begin() + std::min<size_t>(outbox_.size(), 100));
        int from = outboxFrom_;
        sending_ = true;
        client_.pushInputs(code_, from, batch, [this, n = (int)batch.size()](const Reply& r) {
            sending_ = false;
            if (r.ok) { outbox_.erase(outbox_.begin(), outbox_.begin() + n); outboxFrom_ += n; failures_ = 0; } else failures_++;
        });
    }
    uint64_t t = platform::nowMs();
    if (!fetching_ && t - lastFetch_ >= 30) {
        fetching_ = true; lastFetch_ = t;
        client_.pullInputs(code_, fetchedTo_, [this](const Reply& r) {
            fetching_ = false;
            if (!r.ok) { failures_++; return; }
            failures_ = 0;
            players = std::max(1, (int)r.body["players"].size());
            for (auto& [slotKey, list] : r.body["inputs"].o) {
                int sl = atoi(slotKey.c_str());
                for (auto& e : list.a) inputs_[(int)e[(size_t)0].i64()][sl] = (uint32_t)e[(size_t)1].i64();
            }
            // advance the fetch point to the first tick still missing an input
            while (ready(fetchedTo_)) fetchedTo_++;
            // forget ticks long past
            while (!inputs_.empty() && inputs_.begin()->first < fetchedTo_ - 200) inputs_.erase(inputs_.begin());
        });
    }
}

}  // namespace hobo_online
