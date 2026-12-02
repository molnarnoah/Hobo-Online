// Drives every endpoint of the Worker against an in-memory SQLite database that behaves like D1.
// No Cloudflare account needed:  npm test
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

// ---- a small D1 stand-in
class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.db, this.sql, a); }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args), success: true }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
}
function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const schema = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
  db.exec(schema); db.exec(schema);   // migrations must be safe to apply twice
  return {
    prepare: (sql) => new Stmt(db, sql),
    batch: async (stmts) => { db.exec('BEGIN'); try { const r = []; for (const s of stmts) r.push(await s.run()); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
  };
}

// ---- a controllable clock
let clock = Date.parse('2026-12-02T12:00:00Z');
Date.now = () => clock;
const advance = (ms) => { clock += ms; };

const env = { DB: d1(), SERVICE_VERSION: 'test' };
async function call(method, path, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await worker.fetch(new Request('https://hobo-online.test' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, body: await res.json() };
}

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok   ' + name); }
  else { failed++; console.log('  FAIL ' + name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

console.log('hobo-online-api tests');

// info
let r = await call('GET', '/health');
check('health', r.status === 200 && r.body.ok && r.body.games === 7 && r.body.db === 'ok', r.body);
r = await call('GET', '/v1/games');
check('seven games listed', r.body.games.length === 7 && r.body.games[0].id === 'hobo1', r.body);
r = await call('GET', '/nope');
check('unknown path is 404', r.status === 404);

// accounts
r = await call('POST', '/v1/auth/register', { username: 'hobofan', password: 'secret123', platform: 'windows' });
check('register', r.status === 201 && r.body.token?.length === 64, r.body);
const alice = r.body.token;
r = await call('POST', '/v1/auth/register', { username: 'HoboFan', password: 'whatever1', platform: '3ds' });
check('username is unique, case-insensitive', r.status === 409 && r.body.error === 'username_taken', r.body);
r = await call('POST', '/v1/auth/register', { username: 'x', password: 'secret123', platform: 'windows' });
check('short username refused', r.status === 400 && r.body.error === 'bad_username');
r = await call('POST', '/v1/auth/register', { username: 'dsplayer', password: 'secret456', platform: '3ds' });
const bob = r.body.token;
r = await call('POST', '/v1/auth/login', { username: 'hobofan', password: 'wrong', platform: 'windows' });
check('wrong password refused', r.status === 401 && r.body.error === 'bad_login');
r = await call('POST', '/v1/auth/login', { username: 'HOBOFAN', password: 'secret123', platform: 'windows' });
check('login', r.status === 200 && r.body.user.username === 'hobofan');
const alice2 = r.body.token;
r = await call('GET', '/v1/me', null, alice2);
check('me', r.status === 200 && r.body.user.username === 'hobofan', r.body);
r = await call('GET', '/v1/me');
check('me needs a token', r.status === 401);

// speedruns
r = await call('POST', '/v1/runs/start', { game: 'hobo3', difficulty: 'normal', platform: 'windows', client_version: 'win-0.9' }, alice);
check('start run', r.status === 201 && r.body.run.id, r.body);
const run1 = r.body.run.id;
advance(10 * 60_000);
r = await call('POST', `/v1/runs/${run1}/finish`, { time_ms: 590_000, splits: [100_000, 250_000, 400_000] }, alice);
check('finish run, rank 1, personal best', r.status === 200 && r.body.rank === 1 && r.body.personal_best === true, r.body);
r = await call('POST', `/v1/runs/${run1}/finish`, { time_ms: 590_000 }, alice);
check('a run finishes once', r.status === 409);

r = await call('POST', '/v1/runs/start', { game: 'hobo3', difficulty: 'normal', platform: '3ds' }, bob);
const run2 = r.body.run.id;
advance(5 * 60_000);
r = await call('POST', `/v1/runs/${run2}/finish`, { time_ms: 20 * 60_000 }, bob);
check('time longer than the server saw is rejected', r.status === 422 && r.body.reason === 'faster_than_server_clock', r.body);
r = await call('POST', '/v1/runs/start', { game: 'hobo3', difficulty: 'normal', platform: '3ds' }, bob);
const run3 = r.body.run.id;
advance(30_000);
r = await call('POST', `/v1/runs/${run3}/finish`, { time_ms: 29_000 }, bob);
check('implausibly fast run is rejected', r.status === 422 && r.body.reason === 'implausibly_fast', r.body);
r = await call('POST', '/v1/runs/start', { game: 'hobo3', difficulty: 'normal', platform: '3ds' }, bob);
const run4 = r.body.run.id;
advance(9 * 60_000);
r = await call('POST', `/v1/runs/${run4}/finish`, { time_ms: 500_000, splits: [300_000, 200_000] }, bob);
check('splits must increase', r.status === 422 && r.body.reason === 'bad_splits', r.body);
r = await call('POST', '/v1/runs/start', { game: 'hobo3', difficulty: 'normal', platform: '3ds' }, bob);
const run5 = r.body.run.id;
advance(9 * 60_000);
r = await call('POST', `/v1/runs/${run5}/finish`, { time_ms: 530_000, splits: [90_000, 200_000, 380_000] }, bob);
check('faster run takes rank 1', r.status === 200 && r.body.rank === 1, r.body);

r = await call('GET', '/v1/leaderboards/hobo3?difficulty=normal');
check('leaderboard order', r.body.entries.length === 2 && r.body.entries[0].username === 'dsplayer' && r.body.entries[1].username === 'hobofan' && r.body.entries[0].time_ms === 530_000, r.body);
r = await call('GET', '/v1/leaderboards/hobo3?difficulty=normal&platform=windows');
check('leaderboard platform filter', r.body.entries.length === 1 && r.body.entries[0].username === 'hobofan', r.body);
r = await call('GET', '/v1/leaderboards/hobo9');
check('unknown game is 404', r.status === 404);
r = await call('GET', `/v1/runs/${run5}`);
check('run details', r.body.run.time_ms === 530_000 && r.body.run.splits.length === 3, r.body);
r = await call('GET', '/v1/users/dsplayer/runs');
check('player page', r.body.personal_bests.length === 1 && r.body.recent.length === 1, r.body);
r = await call('POST', '/v1/runs/start', { game: 'hobo1', difficulty: 'easy' }, alice);
const run6 = r.body.run.id;
r = await call('POST', `/v1/runs/${run6}/abandon`, {}, alice);
check('abandon a run', r.status === 200);

// online co-op
r = await call('POST', '/v1/coop/rooms', { game: 'hobo2', difficulty: 'hard', platform: 'windows' }, alice);
check('create room', r.status === 201 && /^[A-Z2-9]{6}$/.test(r.body.room.code) && r.body.slot === 1, r.body);
const code = r.body.room.code;
r = await call('GET', '/v1/coop/rooms?game=hobo2');
check('room is listed', r.body.rooms.some((x) => x.code === code && x.host === 'hobofan'), r.body);
r = await call('POST', `/v1/coop/rooms/${code}/start`, {}, alice);
check('cannot start alone', r.status === 400 && r.body.error === 'need_players', r.body);
r = await call('POST', `/v1/coop/rooms/${code.toLowerCase()}/join`, { platform: '3ds' }, bob);
check('join by code (any case)', r.status === 200 && r.body.slot === 2 && r.body.room.players.length === 2, r.body);
r = await call('GET', '/v1/coop/rooms?game=hobo2');
check('full room leaves the list', !r.body.rooms.some((x) => x.code === code));
r = await call('POST', `/v1/coop/rooms/${code}/ready`, {}, alice);
r = await call('POST', `/v1/coop/rooms/${code}/start`, {}, alice);
check('cannot start until all ready', r.status === 400 && r.body.error === 'not_ready', r.body);
r = await call('POST', `/v1/coop/rooms/${code}/ready`, {}, bob);
r = await call('POST', `/v1/coop/rooms/${code}/start`, {}, bob);
check('only the host starts', r.status === 403);
r = await call('POST', `/v1/coop/rooms/${code}/start`, {}, alice);
check('host starts the game', r.status === 200 && r.body.room.status === 'playing', r.body);
r = await call('POST', `/v1/coop/rooms/${code}/inputs`, { from_tick: 0, bits: [1, 1, 3, 0, 16] }, alice);
check('push inputs', r.status === 200 && r.body.stored_to === 4, r.body);
r = await call('POST', `/v1/coop/rooms/${code}/inputs`, { from_tick: 0, bits: [2, 2, 2] }, bob);
r = await call('GET', `/v1/coop/rooms/${code}/inputs?since=0`, null, bob);
check('guest reads host inputs', JSON.stringify(r.body.inputs['1']) === JSON.stringify([[0, 1], [1, 1], [2, 3], [3, 0], [4, 16]]), r.body);
r = await call('GET', `/v1/coop/rooms/${code}/inputs?since=1`, null, alice);
check('host reads guest inputs from a tick', JSON.stringify(r.body.inputs['2']) === JSON.stringify([[1, 2], [2, 2]]), r.body);
r = await call('POST', `/v1/coop/rooms/${code}/inputs`, { from_tick: 0, bits: [9] }, alice);
r = await call('GET', `/v1/coop/rooms/${code}/inputs?since=0`, null, bob);
check('a sent tick cannot be rewritten', r.body.inputs['1'][0][1] === 1, r.body);
r = await call('POST', `/v1/coop/rooms/${code}/inputs`, { from_tick: 0, bits: [1] }, null);
check('inputs need a token', r.status === 401);

// co-op speedrun
r = await call('POST', '/v1/runs/start', { game: 'hobo2', category: 'coop', difficulty: 'hard', room_code: code }, alice);
check('co-op run in a started room', r.status === 201, r.body);
const run7 = r.body.run.id;
advance(8 * 60_000);
r = await call('POST', `/v1/runs/${run7}/finish`, { time_ms: 470_000 }, alice);
r = await call('GET', '/v1/leaderboards/hobo2?category=coop&difficulty=hard');
check('co-op board', r.body.entries.length === 1 && r.body.entries[0].room_code === code, r.body);
r = await call('POST', '/v1/runs/start', { game: 'hobo4', category: 'coop', difficulty: 'hard', room_code: code }, alice);
check('co-op run must match the room game', r.status === 400 && r.body.error === 'not_in_room', r.body);

// idle players drop out
advance(3 * 60_000);
r = await call('GET', `/v1/coop/rooms/${code}`, null, alice);
check('silent guest is dropped', r.body.room.players.length === 1 && r.body.room.players[0].username === 'hobofan', r.body);
r = await call('POST', `/v1/coop/rooms/${code}/leave`, {}, alice);
r = await call('GET', `/v1/coop/rooms/${code}`);
check('empty room closes', r.body.room.status === 'closed', r.body);

r = await call('POST', '/v1/auth/logout', {}, alice2);
r = await call('GET', '/v1/me', null, alice2);
check('logout ends the session', r.status === 401);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
