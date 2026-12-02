# Hobo Online

Online services for the fan ports of Armor Games' **Hobo 1–7** on Windows and Nintendo 3DS: player accounts,
**speedrun leaderboards** and **online co-op**. One backend serves all seven games.

| Piece | Name |
| --- | --- |
| Cloudflare Worker | `hobo-online-api` |
| Cloudflare D1 database | `hobo-online-db` |
| Client library (C++17, Windows + 3DS) | `clients/cpp/` |
| Leaderboard web page | `GET /` on the Worker |

This is an unofficial fan project. It holds no game assets; clients only send times, splits and button inputs.

## What works (v0.1.0)

- **Accounts**: username + password (PBKDF2-SHA256, 100k rounds), 30-day bearer tokens, per-platform sessions.
- **Speedrun leaderboards**: a run is opened on the server when a new game starts and closed once at the ending,
  so the server's clock bounds every time. Boards per game × difficulty (easy / normal / hard) × category
  (solo `any`, `coop`), best time per player, optional platform filter, checkpoint splits, personal bests,
  player pages. Rejected: times longer than the server saw, splits out of order, implausibly fast runs.
- **Online co-op**: rooms with a 6-letter code (no 0/O/1/I, easy to type on a 3DS), public lobby list, ready
  check, host start, players who go silent for 2 minutes drop out, host hand-over, rooms close when empty.
  Gameplay sync is **lockstep**: every player sends one 32-bit input word per game tick (25 per second),
  a few ticks ahead (`input_delay`); a tick is simulated once every player's word for it is known, so both
  machines run the same game. The relay keeps the last 30 seconds of inputs.
- **Co-op speedruns**: a run in category `coop` must be started from a co-op room that is playing that game.
- **Web leaderboards**: the Worker's root page lists the boards for all seven games.

## Clients

`clients/cpp/` is the shared client: `hobo_online.h/.cpp` (API calls on a background thread, results handed
back on the game thread by `poll()`, a small JSON parser, `SpeedrunTimer`, `CoopSession`) plus one platform file:

| File | Platform | HTTP |
| --- | --- | --- |
| `platform_win.cpp` | Windows | WinHTTP (HTTPS, system certificates) |
| `platform_3ds.cpp` | Nintendo 3DS | `httpc` system service, libctru threads |
| `platform_posix.cpp` | Linux / tests | plain HTTP sockets |

Both ports already include it:

- **Windows**: put `hobo_online.cfg` next to `hoboN.exe`. The run clock and the last result show in the title bar.
- **3DS**: put `hobo_online.cfg` in `sdmc:/3ds/`. The run clock shows on the bottom screen during play, results as a message.

```ini
# hobo_online.cfg — first start: username + password (+ register = yes for a new account).
# After signing in the game replaces the password with a session token.
base_url = https://hobo-online-api.molnarnoahh.workers.dev
username = yourname
password = yourpassword
register = yes
```

A speedrun starts when you pick **New game** (not a saved checkpoint), splits at each checkpoint and is
submitted when the ending starts. Restarting from an earlier checkpoint ends the run.

**Not done yet:** the co-op lobby and lockstep layer are in both clients, but the games themselves still have
one Hobo. Playing co-op needs a second player character in the game runtime, driven by the second player's
input words, plus lobby screens. `clients/cpp/client_test.cpp` shows the whole flow, including 200 lockstep
ticks between a Windows and a 3DS client.

## Set up and deploy

You need a Cloudflare account and Node 18+.

```bash
npm install
npx wrangler login
npx wrangler d1 create hobo-online-db            # copy the printed database_id into wrangler.toml
npm run db:migrate:remote
npm run deploy                                    # prints https://hobo-online-api.<you>.workers.dev
curl https://hobo-online-api.<you>.workers.dev/health
```

GitHub Actions (`.github/workflows/deploy.yml`) runs the tests on every push and deploys `main` when the
repository has the secrets `CLOUDFLARE_API_TOKEN` (Workers + D1 edit) and `CLOUDFLARE_ACCOUNT_ID`. It finds
or creates the `hobo-online-db` database by name and applies the migrations before deploying.

## Tests

- `npm test` drives every endpoint against an in-memory SQLite database that behaves like D1 (42 checks).
- `node --experimental-sqlite test/serve-local.mjs 8787` serves the Worker locally;
  `clients/cpp/client_test.cpp` (built with `platform_posix.cpp`) runs two clients against it.

## API

JSON in, JSON out. Signed-in calls send `Authorization: Bearer <token>`. Errors look like
`{ "ok": false, "error": "code", "message": "..." }` with a matching HTTP status.

| Method | Path | Body / query | Notes |
| --- | --- | --- | --- |
| GET | `/health` | | service, version, database status |
| GET | `/v1/games` | | the seven games, categories, difficulties, platforms |
| POST | `/v1/auth/register` | `username, password, platform` | returns `token` |
| POST | `/v1/auth/login` | `username, password, platform` | returns `token` |
| POST | `/v1/auth/logout` | | ends this session |
| GET | `/v1/me` | | account and personal bests |
| POST | `/v1/runs/start` | `game, difficulty, category?, platform?, client_version?, room_code?` | opens a run |
| POST | `/v1/runs/:id/finish` | `time_ms, splits?` | returns `rank`, `personal_best`; 422 with `reason` if rejected |
| POST | `/v1/runs/:id/abandon` | | |
| GET | `/v1/runs/:id` | | |
| GET | `/v1/leaderboards/:game` | `difficulty, category, platform?, limit?` | best time per player |
| GET | `/v1/users/:name/runs` | | personal bests and recent runs |
| GET | `/v1/coop/rooms` | `game?` | open public lobbies |
| POST | `/v1/coop/rooms` | `game, difficulty?, checkpoint?, input_delay?, public?, platform?` | returns the room and `slot: 1` |
| GET | `/v1/coop/rooms/:code` | | room state (polling it keeps you in the room) |
| POST | `/v1/coop/rooms/:code/join` | `platform?` | returns your `slot` |
| POST | `/v1/coop/rooms/:code/ready` | `ready?` | |
| POST | `/v1/coop/rooms/:code/start` | | host only, everyone ready |
| POST | `/v1/coop/rooms/:code/leave` | | |
| POST | `/v1/coop/rooms/:code/inputs` | `from_tick, bits[]` | up to 100 input words; a sent tick can't be changed |
| GET | `/v1/coop/rooms/:code/inputs` | `since` | other players' words: `{ "2": [[tick, bits], ...] }` |

Games are `hobo1` … `hobo7`; difficulties `easy`, `normal`, `hard`; categories `any`, `coop`;
platforms `windows`, `3ds`.

## Limits and next steps

- The input relay runs on D1 over HTTP polling, which suits the 3DS (no WebSockets there). Expect roughly
  100–300 ms between players; `input_delay` hides part of it. A Durable Object relay with WebSockets for
  Windows–Windows games is the natural next step.
- Run times are checked against the server clock, splits and a minimum length; there is no replay check.
- The 3DS's TLS support is old. If a 3DS can't reach the HTTPS address, set `base_url` to the `http://` form.
