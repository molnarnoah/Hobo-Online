// End-to-end test of the C++ client against a local server (test/serve-local.mjs):
// two players sign up, one sets a speedrun time, both join a co-op room and play 200 lockstep ticks.
#include "hobo_online.h"
#include <cstdio>
#include <cstdlib>
using namespace hobo_online;

static int fails = 0;
static void check(const char* what, bool ok) { printf("  %s %s\n", ok ? "ok  " : "FAIL", what); if (!ok) fails++; }
template <class F> static void until(Client& a, Client& b, F done, int ms = 5000) {
    for (int t = 0; t < ms / 5 && !done(); t++) { a.poll(); b.poll(); platform::sleepMs(5); }
}

int main(int argc, char** argv) {
    std::string base = argc > 1 ? argv[1] : "http://localhost:8787";
    Config ca; ca.baseUrl = base; ca.platform = "windows"; ca.clientVersion = "test";
    Config cb = ca; cb.platform = "3ds";
    Client a(ca), b(cb);
    char user[32]; snprintf(user, sizeof user, "t%05d", rand() % 100000);
    bool done = false; Reply last;
    auto wait = [&](auto fn) { done = false; fn([&](const Reply& r) { last = r; done = true; }); until(a, b, [&] { return done; }); return last; };

    Reply r = wait([&](Callback k) { a.health(k); });
    check("health", r.ok && r.body["games"].i64() == 7);
    r = wait([&](Callback k) { a.registerAccount(std::string(user) + "a", "password1", k); });
    check("register player A", r.ok && a.signedIn());
    r = wait([&](Callback k) { b.registerAccount(std::string(user) + "b", "password2", k); });
    check("register player B", r.ok && b.signedIn());
    r = wait([&](Callback k) { a.login(std::string(user) + "a", "password1", k); });
    check("login", r.ok);

    // speedrun through the timer, driven by fake game states
    SpeedrunTimer timer(a, "hobo5");
    GameState s; s.difficulty = 1; s.newGame = true; s.gameplay = true;
    timer.update(s); s.newGame = false;
    until(a, b, [&] { return false; }, 300);
    s.checkpoint = 1; timer.update(s); platform::sleepMs(300);
    s.checkpoint = 2; timer.update(s); platform::sleepMs(300);
    s.checkpoint = 3; timer.update(s); platform::sleepMs(600);
    s.ending = true; timer.update(s);
    until(a, b, [&] { return timer.lastResult.rfind("Run", 0) == 0; });
    printf("       timer: %s\n", timer.lastResult.c_str());
    check("speedrun submitted with 3 splits", timer.lastResult.find("rank 1") != std::string::npos);
    r = wait([&](Callback k) { b.leaderboard("hobo5", "hard", "any", 10, k); });
    check("leaderboard shows the run", r.ok && r.body["entries"].size() >= 1 && r.body["entries"][(size_t)0]["splits"].size() == 3);

    // co-op lobby
    r = wait([&](Callback k) { a.createRoom("hobo4", "normal", 0, 4, k); });
    std::string code = r.body["room"]["code"].str();
    check("create room", r.ok && code.size() == 6);
    r = wait([&](Callback k) { b.listRooms("hobo4", k); });
    bool listed = false; for (auto& x : r.body["rooms"].a) if (x["code"].str() == code) listed = true;
    check("room is listed", listed);
    r = wait([&](Callback k) { b.joinRoom(code, k); });
    check("join room", r.ok && r.body["slot"].i64() == 2);
    wait([&](Callback k) { a.setReady(code, true, k); });
    wait([&](Callback k) { b.setReady(code, true, k); });
    r = wait([&](Callback k) { a.startRoom(code, k); });
    check("start room", r.ok && r.body["room"]["status"].str() == "playing");

    // lockstep: both sides simulate 200 ticks; each tick needs both inputs; compare what each side saw
    CoopSession sa(a, code, 1, 4), sb(b, code, 2, 4);
    int ta = 0, tb = 0; uint64_t hashA = 0, hashB = 0; uint64_t t0 = platform::nowMs();
    while ((ta < 200 || tb < 200) && platform::nowMs() - t0 < 30000) {
        if (sa.localTick() < ta + 8 && sa.localTick() < 204) sa.sendLocal((uint32_t)(ta * 7 + 1));
        if (sb.localTick() < tb + 8 && sb.localTick() < 204) sb.sendLocal((uint32_t)(tb * 13 + 2));
        sa.pump(); sb.pump(); a.poll(); b.poll();
        while (ta < 200 && sa.ready(ta)) { hashA = hashA * 31 + sa.input(ta, 1) * 3 + sa.input(ta, 2); ta++; }
        while (tb < 200 && sb.ready(tb)) { hashB = hashB * 31 + sb.input(tb, 1) * 3 + sb.input(tb, 2); tb++; }
        platform::sleepMs(2);
    }
    printf("       lockstep: A at tick %d, B at tick %d, %.1f s\n", ta, tb, (platform::nowMs() - t0) / 1000.0);
    check("both sides played 200 ticks with identical inputs", ta == 200 && tb == 200 && hashA == hashB);

    r = wait([&](Callback k) { a.leaveRoom(code, k); });
    check("leave room", r.ok);
    printf("%s\n", fails ? "FAILED" : "all passed");
    return fails ? 1 : 0;
}
