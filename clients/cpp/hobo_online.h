// Hobo Online client: accounts, speedrun submission and online co-op for the Hobo 1-7 ports.
// Plain C++17, no dependencies. One platform file supplies HTTP and threads:
//   platform_win.cpp  (WinHTTP, Windows)      platform_3ds.cpp (httpc + libctru threads, Nintendo 3DS)
//   platform_posix.cpp (plain-HTTP sockets, host tests)
//
// All network calls run on one background thread; their results are handed back on the game's own
// thread by poll(), so callbacks may touch game state. Call poll() once per frame.
#pragma once
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace hobo_online {

// ------------------------------------------------------------------ minimal JSON
struct Json {
    enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
    bool b = false; double n = 0; std::string s;
    std::vector<Json> a; std::map<std::string, Json> o;
    static Json parse(const std::string& text, bool* ok = nullptr);
    std::string dump() const;
    const Json& operator[](const char* k) const;          // missing key -> null
    const Json& operator[](size_t i) const;               // out of range -> null
    bool has(const char* k) const { return type == Obj && o.count(k); }
    double num(double d = 0) const { return type == Num ? n : d; }
    long long i64(long long d = 0) const { return type == Num ? (long long)n : d; }
    std::string str(const std::string& d = "") const { return type == Str ? s : d; }
    bool truthy() const { return type == Bool ? b : type != Null; }
    size_t size() const { return type == Arr ? a.size() : type == Obj ? o.size() : 0; }
    // builders
    static Json object() { Json j; j.type = Obj; return j; }
    static Json array() { Json j; j.type = Arr; return j; }
    static Json of(const std::string& v) { Json j; j.type = Str; j.s = v; return j; }
    static Json of(const char* v) { return of(std::string(v)); }
    static Json of(double v) { Json j; j.type = Num; j.n = v; return j; }
    static Json of(int v) { return of((double)v); }
    static Json of(long long v) { return of((double)v); }
    static Json of(bool v) { Json j; j.type = Bool; j.b = v; return j; }
    Json& set(const std::string& k, Json v) { type = Obj; o[k] = std::move(v); return *this; }
    Json& push(Json v) { type = Arr; a.push_back(std::move(v)); return *this; }
};

// ------------------------------------------------------------------ platform layer
struct HttpResult { int status = 0; std::string body; std::string error; };   // status 0 = no connection
namespace platform {
    HttpResult request(const std::string& method, const std::string& url, const std::string& body, const std::string& bearer);
    void* startThread(void (*fn)(void*), void* arg);      // returns a handle for joinThread
    void joinThread(void* handle);
    void* newMutex(); void lock(void* m); void unlock(void* m); void freeMutex(void* m);
    void sleepMs(int ms);
    uint64_t nowMs();                                     // monotonic milliseconds
}

// ------------------------------------------------------------------ the client
struct Reply {
    int status = 0;            // HTTP status, 0 when the server could not be reached
    bool ok = false;           // the server said ok
    std::string error;         // the server's error code, or "offline"
    std::string message;       // a sentence for the player
    Json body;
};
using Callback = std::function<void(const Reply&)>;

struct Config {
    std::string baseUrl = "https://hobo-online-api.molnarnoahh.workers.dev";
    std::string platform = "windows";          // windows | 3ds
    std::string clientVersion;
    std::string username, token;               // saved session
};
bool loadConfig(const std::string& path, Config& c);   // key = value lines
bool saveConfig(const std::string& path, const Config& c);

class Client {
public:
    explicit Client(Config cfg);
    ~Client();
    Config& config() { return cfg_; }
    bool signedIn() const { return !cfg_.token.empty(); }

    void poll();                                // run finished callbacks on the caller's thread
    void call(const std::string& method, const std::string& path, const Json& body, Callback cb);

    // accounts (a successful call stores the token in config(); save it with saveConfig)
    void registerAccount(const std::string& user, const std::string& pass, Callback cb);
    void login(const std::string& user, const std::string& pass, Callback cb);
    void logout(Callback cb);
    void health(Callback cb);

    // speedruns
    void startRun(const std::string& game, const std::string& difficulty, const std::string& category, const std::string& roomCode, Callback cb);
    void finishRun(const std::string& runId, long long timeMs, const std::vector<long long>& splitsMs, Callback cb);
    void abandonRun(const std::string& runId, Callback cb);
    void leaderboard(const std::string& game, const std::string& difficulty, const std::string& category, int limit, Callback cb);

    // co-op lobby
    void listRooms(const std::string& game, Callback cb);
    void createRoom(const std::string& game, const std::string& difficulty, int checkpoint, int inputDelay, Callback cb);
    void joinRoom(const std::string& code, Callback cb);
    void roomState(const std::string& code, Callback cb);
    void setReady(const std::string& code, bool ready, Callback cb);
    void startRoom(const std::string& code, Callback cb);
    void leaveRoom(const std::string& code, Callback cb);
    void pushInputs(const std::string& code, int fromTick, const std::vector<uint32_t>& bits, Callback cb);
    void pullInputs(const std::string& code, int sinceTick, Callback cb);

    struct Job { std::string method, path, body; Callback cb; Reply reply; };
private:
    static void workerMain(void* self);
    Config cfg_;
    void* mutex_ = nullptr; void* thread_ = nullptr;
    volatile bool quit_ = false;
    std::vector<std::shared_ptr<Job>> pending_, done_;
};

// ------------------------------------------------------------------ speedrun timer
// Feed it the game's state once per game tick. It starts a run when a new game begins from the first
// checkpoint, splits at each checkpoint, and finishes at the ending. Real time from the first gameplay
// frame to the ending, paused while the game is paused or suspended (call pause()).
struct GameState {
    int rootFrame = 0;          // the Flash main timeline frame
    int checkpoint = 0;         // the game's "passwordnumber"
    int difficulty = 0;         // -1 easy, 0 normal, 1 hard
    bool gameplay = false;      // a level is being played (not a menu, story or game over)
    bool ending = false;        // the ending has started
    bool newGame = false;       // set on the tick a game is started from the start (not from a save)
};
class SpeedrunTimer {
public:
    SpeedrunTimer(Client& c, std::string game) : client_(c), game_(std::move(game)) {}
    void update(const GameState& s);
    void pause(bool p);
    bool running() const { return running_; }
    long long elapsedMs() const;
    const std::vector<long long>& splits() const { return splits_; }
    std::string lastResult;     // a line to show the player: "Run submitted: rank 3" etc.
    std::string category = "any", roomCode;
private:
    Client& client_; std::string game_;
    bool running_ = false, paused_ = false; std::string runId_;
    uint64_t startMs_ = 0, pausedAt_ = 0, pausedTotal_ = 0;
    int lastCheckpoint_ = 0; std::string difficulty_;
    std::vector<long long> splits_;
};

// ------------------------------------------------------------------ co-op lockstep
// Two players run the same game; each sends one 32-bit input word per game tick (buttons pressed),
// inputDelay ticks ahead. A tick may be simulated once every player's word for it has arrived.
class CoopSession {
public:
    CoopSession(Client& c, std::string code, int slot, int inputDelay)
        : client_(c), code_(std::move(code)), slot_(slot), delay_(inputDelay) {}
    // Called once per game tick with the local buttons; queues them for tick + delay.
    void sendLocal(uint32_t bits);
    // True when the inputs of every player for this tick are known.
    bool ready(int tick) const;
    uint32_t input(int tick, int slot) const;    // the input word a player sent for a tick
    void pump();                                 // call every frame: sends and fetches in the background
    int slot() const { return slot_; }
    int localTick() const { return nextSend_; }
    int players = 2;
    bool lost() const { return failures_ > 30; }
private:
    Client& client_; std::string code_; int slot_, delay_;
    std::map<int, std::map<int, uint32_t>> inputs_;   // tick -> slot -> bits
    std::vector<uint32_t> outbox_; int outboxFrom_ = 0, nextSend_ = 0;
    int fetchedTo_ = 0; bool sending_ = false, fetching_ = false; int failures_ = 0;
    uint64_t lastFetch_ = 0;
};

}  // namespace hobo_online
