// hobo-online-api: online services for the Hobo 1-7 Windows and Nintendo 3DS ports.
//   accounts          POST /v1/auth/register, /v1/auth/login, /v1/auth/logout, GET /v1/me
//   speedruns         POST /v1/runs/start, /v1/runs/:id/finish, /v1/runs/:id/abandon
//                     GET  /v1/leaderboards/:game, /v1/runs/:id, /v1/users/:name/runs
//   online co-op      POST /v1/coop/rooms, /v1/coop/rooms/:code/{join,ready,leave,start,inputs}
//                     GET  /v1/coop/rooms, /v1/coop/rooms/:code, /v1/coop/rooms/:code/inputs?since=
//   info              GET  /health, /v1/games
// Everything is JSON. Signed-in calls send "Authorization: Bearer <token>".

export const GAMES = {
  hobo1: { title: 'Hobo', checkpoints: 3, minRunMs: 120_000 },
  hobo2: { title: 'Hobo 2: Prison Brawl', checkpoints: 3, minRunMs: 120_000 },
  hobo3: { title: 'Hobo 3: Wanted', checkpoints: 3, minRunMs: 120_000 },
  hobo4: { title: 'Hobo 4: Total War', checkpoints: 3, minRunMs: 120_000 },
  hobo5: { title: 'Hobo 5: Space Brawls', checkpoints: 3, minRunMs: 120_000 },
  hobo6: { title: 'Hobo 6: Hell', checkpoints: 3, minRunMs: 120_000 },
  hobo7: { title: 'Hobo 7: Heaven', checkpoints: 3, minRunMs: 120_000 },
};
export const CATEGORIES = ['any', 'coop'];
export const DIFFICULTIES = ['easy', 'normal', 'hard'];
export const PLATFORMS = ['windows', '3ds'];

const SESSION_DAYS = 30;
const RUN_MAX_HOURS = 12;               // a run left open longer than this can't be finished
const CLOCK_SLACK_MS = 5_000;           // network delay allowed between the client's clock and ours
const ROOM_IDLE_MS = 2 * 60 * 1000;     // a player not seen this long is dropped from the room
const INPUT_KEEP_TICKS = 750;           // input history kept per room (30 s at 25 ticks/s)
const MAX_INPUT_BATCH = 100;

class ApiError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}
const bad = (code, message) => new ApiError(400, code, message);

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } });
}
const now = () => Date.now();

// ---------------------------------------------------------------- crypto helpers
const enc = new TextEncoder();
function hex(buf) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
function randomHex(bytes) { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return hex(a); }
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, key, 256);
  return hex(bits);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I: easy to type on a 3DS keyboard
function roomCode() { const a = new Uint8Array(6); crypto.getRandomValues(a); return [...a].map((b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join(''); }

// ---------------------------------------------------------------- request helpers
async function body(req) {
  if (req.method !== 'POST') return {};
  const t = await req.text();
  if (!t) return {};
  if (t.length > 64 * 1024) throw bad('too_large', 'Request body is too large.');
  try { const v = JSON.parse(t); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch {}
  throw bad('bad_json', 'Body must be a JSON object.');
}
function oneOf(v, list, name) { if (!list.includes(v)) throw bad('bad_' + name, `${name} must be one of: ${list.join(', ')}`); return v; }
function intIn(v, lo, hi, name) {
  if (!Number.isInteger(v) || v < lo || v > hi) throw bad('bad_' + name, `${name} must be a whole number from ${lo} to ${hi}.`);
  return v;
}
function platformOf(v) { return oneOf(String(v || '').toLowerCase(), PLATFORMS, 'platform'); }

async function currentUser(req, env) {
  const h = req.headers.get('authorization') || '';
  const m = h.match(/^Bearer\s+([0-9a-f]{64})$/i);
  if (!m) return null;
  const row = await env.DB.prepare(
    'SELECT u.id, u.username, s.platform FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
  ).bind(await sha256(m[1].toLowerCase()), now()).first();
  return row || null;
}
function need(user) { if (!user) throw new ApiError(401, 'unauthorized', 'Sign in first.'); return user; }

// ---------------------------------------------------------------- accounts
async function register(c) {
  const b = await body(c.req);
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!/^[A-Za-z0-9_\-]{3,16}$/.test(username)) throw bad('bad_username', 'Username: 3-16 letters, digits, _ or -.');
  if (password.length < 6 || password.length > 72) throw bad('bad_password', 'Password: 6-72 characters.');
  const platform = platformOf(b.platform);
  const exists = await c.env.DB.prepare('SELECT 1 FROM users WHERE username_key = ?').bind(username.toLowerCase()).first();
  if (exists) throw new ApiError(409, 'username_taken', 'That username is taken.');
  const salt = randomHex(16);
  const r = await c.env.DB.prepare('INSERT INTO users (username, username_key, pass_hash, pass_salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(username, username.toLowerCase(), await hashPassword(password, salt), salt, now()).run();
  const id = r.meta.last_row_id;
  return json({ ok: true, user: { id, username }, ...(await newSession(c.env, id, platform)) }, 201);
}
async function newSession(env, userId, platform) {
  const token = randomHex(32);
  const expires = now() + SESSION_DAYS * 86400_000;
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, platform, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256(token), userId, platform, now(), expires).run();
  return { token, expires_at: expires };
}
async function login(c) {
  const b = await body(c.req);
  const platform = platformOf(b.platform);
  const u = await c.env.DB.prepare('SELECT id, username, pass_hash, pass_salt FROM users WHERE username_key = ?')
    .bind(String(b.username || '').trim().toLowerCase()).first();
  const ok = u && safeEqual(await hashPassword(String(b.password || ''), u.pass_salt), u.pass_hash);
  if (!ok) throw new ApiError(401, 'bad_login', 'Wrong username or password.');
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at < ?').bind(u.id, now()).run();
  return json({ ok: true, user: { id: u.id, username: u.username }, ...(await newSession(c.env, u.id, platform)) });
}
async function logout(c) {
  need(c.user);
  const m = (c.req.headers.get('authorization') || '').match(/^Bearer\s+([0-9a-f]{64})$/i);
  await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(m[1].toLowerCase())).run();
  return json({ ok: true });
}
async function me(c) {
  const u = need(c.user);
  const pbs = await personalBests(c.env, u.id);
  return json({ ok: true, user: { id: u.id, username: u.username, platform: u.platform }, personal_bests: pbs });
}

// ---------------------------------------------------------------- speedruns
function gameOf(v) { const g = String(v || '').toLowerCase(); if (!GAMES[g]) throw new ApiError(404, 'unknown_game', 'Games are hobo1 to hobo7.'); return g; }

async function startRun(c) {
  const u = need(c.user);
  const b = await body(c.req);
  const game = gameOf(b.game);
  const category = oneOf(b.category || 'any', CATEGORIES, 'category');
  const difficulty = oneOf(b.difficulty, DIFFICULTIES, 'difficulty');
  const platform = platformOf(b.platform || u.platform);
  let room = null;
  if (category === 'coop') {
    room = String(b.room_code || '').toUpperCase();
    const p = await c.env.DB.prepare("SELECT r.status, r.game FROM room_players p JOIN rooms r ON r.code = p.room_code WHERE p.room_code = ? AND p.user_id = ?").bind(room, u.id).first();
    if (!p || p.status !== 'playing' || p.game !== game) throw bad('not_in_room', 'A co-op run needs a co-op room of this game that has started.');
  }
  // one open run per player per game: starting again abandons the old one
  await c.env.DB.prepare("UPDATE runs SET status = 'abandoned' WHERE user_id = ? AND game = ? AND status = 'running'").bind(u.id, game).run();
  const id = randomHex(12);
  const t = now();
  await c.env.DB.prepare('INSERT INTO runs (id, user_id, game, category, difficulty, platform, client_version, status, room_code, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, u.id, game, category, difficulty, platform, String(b.client_version || '').slice(0, 32), 'running', room, t).run();
  return json({ ok: true, run: { id, game, category, difficulty, platform, started_at: t } }, 201);
}

async function finishRun(c) {
  const u = need(c.user);
  const b = await body(c.req);
  const run = await c.env.DB.prepare('SELECT * FROM runs WHERE id = ?').bind(c.params.id).first();
  if (!run || run.user_id !== u.id) throw new ApiError(404, 'unknown_run', 'No such run of yours.');
  if (run.status !== 'running') throw new ApiError(409, 'run_closed', `This run is already ${run.status}.`);
  const time = intIn(b.time_ms, 1, RUN_MAX_HOURS * 3600_000, 'time_ms');
  const splits = Array.isArray(b.splits) ? b.splits : [];
  const g = GAMES[run.game];
  const t = now();
  const elapsed = t - run.started_at;
  let reason = null;
  if (splits.length > g.checkpoints) reason = 'too_many_splits';
  else if (!splits.every((s, i) => Number.isInteger(s) && s > 0 && s < time && (i === 0 || s > splits[i - 1]))) reason = 'bad_splits';
  else if (time > elapsed + CLOCK_SLACK_MS) reason = 'faster_than_server_clock';   // the game can't have run longer than the run was open
  else if (elapsed > RUN_MAX_HOURS * 3600_000) reason = 'run_expired';
  else if (time < (c.env.MIN_RUN_MS ? Number(c.env.MIN_RUN_MS) : g.minRunMs)) reason = 'implausibly_fast';   // MIN_RUN_MS: local testing only
  const status = reason ? 'rejected' : 'finished';
  await c.env.DB.prepare('UPDATE runs SET status = ?, time_ms = ?, splits = ?, reject_reason = ?, finished_at = ? WHERE id = ?')
    .bind(status, time, JSON.stringify(splits), reason, t, run.id).run();
  if (reason) return json({ ok: false, error: 'run_rejected', reason, message: 'The run was not accepted.' }, 422);
  const rank = await rankOf(c.env, run.game, run.category, run.difficulty, time);
  const pb = await c.env.DB.prepare("SELECT MIN(time_ms) AS best FROM runs WHERE user_id = ? AND game = ? AND category = ? AND difficulty = ? AND status = 'finished'")
    .bind(u.id, run.game, run.category, run.difficulty).first();
  return json({ ok: true, run: { id: run.id, time_ms: time, status }, rank, personal_best: pb.best === time });
}

async function abandonRun(c) {
  const u = need(c.user);
  const r = await c.env.DB.prepare("UPDATE runs SET status = 'abandoned' WHERE id = ? AND user_id = ? AND status = 'running'").bind(c.params.id, u.id).run();
  if (!r.meta.changes) throw new ApiError(404, 'unknown_run', 'No open run with that id.');
  return json({ ok: true });
}

// best finished time per player for one board, then the rank of a time on it
const BOARD_SQL = `SELECT u.username, b.time_ms, r.id AS run_id, r.platform, r.splits, r.finished_at, r.room_code
  FROM (SELECT user_id, MIN(time_ms) AS time_ms FROM runs WHERE game = ? AND category = ? AND difficulty = ? AND status = 'finished' GROUP BY user_id) b
  JOIN runs r ON r.id = (SELECT id FROM runs WHERE user_id = b.user_id AND game = ? AND category = ? AND difficulty = ? AND status = 'finished' AND time_ms = b.time_ms ORDER BY finished_at LIMIT 1)
  JOIN users u ON u.id = b.user_id`;
async function rankOf(env, game, category, difficulty, time) {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT user_id, MIN(time_ms) AS t FROM runs WHERE game = ? AND category = ? AND difficulty = ? AND status = 'finished' GROUP BY user_id) WHERE t < ?`)
    .bind(game, category, difficulty, time).first();
  return r.n + 1;
}
async function leaderboard(c) {
  const game = gameOf(c.params.game);
  const q = c.url.searchParams;
  const category = oneOf(q.get('category') || 'any', CATEGORIES, 'category');
  const difficulty = oneOf(q.get('difficulty') || 'normal', DIFFICULTIES, 'difficulty');
  const platform = q.get('platform') ? platformOf(q.get('platform')) : null;
  const limit = Math.min(100, Math.max(1, parseInt(q.get('limit') || '25', 10) || 25));
  const rows = (await c.env.DB.prepare(BOARD_SQL + (platform ? ' WHERE r.platform = ?' : '') + ' ORDER BY b.time_ms, r.finished_at LIMIT ?')
    .bind(game, category, difficulty, game, category, difficulty, ...(platform ? [platform] : []), limit).all()).results;
  const entries = rows.map((r, i) => ({ rank: i + 1, username: r.username, time_ms: r.time_ms, platform: r.platform, run_id: r.run_id, splits: JSON.parse(r.splits || '[]'), finished_at: r.finished_at, ...(r.room_code ? { room_code: r.room_code } : {}) }));
  return json({ ok: true, game, title: GAMES[game].title, category, difficulty, platform, entries });
}
async function getRun(c) {
  const r = await c.env.DB.prepare('SELECT r.*, u.username FROM runs r JOIN users u ON u.id = r.user_id WHERE r.id = ?').bind(c.params.id).first();
  if (!r) throw new ApiError(404, 'unknown_run', 'No such run.');
  return json({ ok: true, run: { id: r.id, username: r.username, game: r.game, category: r.category, difficulty: r.difficulty, platform: r.platform, status: r.status, time_ms: r.time_ms, splits: JSON.parse(r.splits || '[]'), started_at: r.started_at, finished_at: r.finished_at, reject_reason: r.reject_reason } });
}
async function personalBests(env, userId) {
  return (await env.DB.prepare("SELECT game, category, difficulty, MIN(time_ms) AS time_ms, COUNT(*) AS runs FROM runs WHERE user_id = ? AND status = 'finished' GROUP BY game, category, difficulty ORDER BY game")
    .bind(userId).all()).results;
}
async function userRuns(c) {
  const u = await c.env.DB.prepare('SELECT id, username FROM users WHERE username_key = ?').bind(String(c.params.name).toLowerCase()).first();
  if (!u) throw new ApiError(404, 'unknown_user', 'No such player.');
  const recent = (await c.env.DB.prepare("SELECT id, game, category, difficulty, platform, time_ms, finished_at FROM runs WHERE user_id = ? AND status = 'finished' ORDER BY finished_at DESC LIMIT 20").bind(u.id).all()).results;
  return json({ ok: true, user: { username: u.username }, personal_bests: await personalBests(c.env, u.id), recent });
}

// ---------------------------------------------------------------- online co-op
async function roomState(env, code) {
  const room = await env.DB.prepare('SELECT * FROM rooms WHERE code = ?').bind(code).first();
  if (!room) return null;
  const players = (await env.DB.prepare('SELECT p.slot, p.ready, p.platform, p.last_seen, u.username FROM room_players p JOIN users u ON u.id = p.user_id WHERE p.room_code = ? ORDER BY p.slot').bind(code).all()).results;
  return {
    code: room.code, game: room.game, difficulty: room.difficulty, checkpoint: room.checkpoint, status: room.status,
    max_players: room.max_players, input_delay: room.input_delay, seed: room.seed, public: !!room.is_public,
    started_at: room.started_at,
    players: players.map((p) => ({ slot: p.slot, username: p.username, platform: p.platform, ready: !!p.ready, last_seen: p.last_seen })),
  };
}
async function dropIdle(env, code) {
  // players gone silent leave; an empty room closes; a room whose host left hands over to the next player
  const t = now();
  await env.DB.prepare('DELETE FROM room_players WHERE room_code = ? AND last_seen < ?').bind(code, t - ROOM_IDLE_MS).run();
  const left = await env.DB.prepare('SELECT user_id FROM room_players WHERE room_code = ? ORDER BY slot LIMIT 1').bind(code).first();
  if (!left) await env.DB.prepare("UPDATE rooms SET status = 'closed', updated_at = ? WHERE code = ? AND status != 'closed'").bind(t, code).run();
  else await env.DB.prepare('UPDATE rooms SET host_id = ? WHERE code = ? AND host_id NOT IN (SELECT user_id FROM room_players WHERE room_code = ?)').bind(left.user_id, code, code).run();
}
async function myRoom(c, code) {
  const u = need(c.user);
  code = String(code || '').toUpperCase();
  await dropIdle(c.env, code);
  const p = await c.env.DB.prepare('SELECT p.slot, r.status, r.host_id FROM room_players p JOIN rooms r ON r.code = p.room_code WHERE p.room_code = ? AND p.user_id = ?').bind(code, u.id).first();
  if (!p) throw new ApiError(404, 'not_in_room', 'You are not in that room.');
  await c.env.DB.prepare('UPDATE room_players SET last_seen = ? WHERE room_code = ? AND user_id = ?').bind(now(), code, u.id).run();
  return { user: u, code, slot: p.slot, status: p.status, isHost: p.host_id === u.id };
}
async function leaveOtherRooms(env, userId) {
  const rooms = (await env.DB.prepare("SELECT p.room_code FROM room_players p JOIN rooms r ON r.code = p.room_code WHERE p.user_id = ? AND r.status != 'closed'").bind(userId).all()).results;
  for (const r of rooms) { await env.DB.prepare('DELETE FROM room_players WHERE room_code = ? AND user_id = ?').bind(r.room_code, userId).run(); await dropIdle(env, r.room_code); }
}
async function createRoom(c) {
  const u = need(c.user);
  const b = await body(c.req);
  const game = gameOf(b.game);
  const difficulty = oneOf(b.difficulty || 'normal', DIFFICULTIES, 'difficulty');
  const checkpoint = intIn(b.checkpoint ?? 0, 0, GAMES[game].checkpoints, 'checkpoint');
  const delay = intIn(b.input_delay ?? 4, 1, 25, 'input_delay');
  const platform = platformOf(b.platform || u.platform);
  await leaveOtherRooms(c.env, u.id);
  const t = now();
  let code;
  for (let i = 0; i < 5; i++) {
    code = roomCode();
    const r = await c.env.DB.prepare('INSERT OR IGNORE INTO rooms (code, game, difficulty, checkpoint, host_id, status, input_delay, seed, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(code, game, difficulty, checkpoint, u.id, 'lobby', delay, Math.floor(Math.random() * 2 ** 31), b.public === false ? 0 : 1, t, t).run();
    if (r.meta.changes) break;
    code = null;
  }
  if (!code) throw new ApiError(503, 'busy', 'Try again.');
  await c.env.DB.prepare('INSERT INTO room_players (room_code, user_id, slot, platform, ready, last_seen) VALUES (?, ?, 1, ?, 0, ?)').bind(code, u.id, platform, t).run();
  return json({ ok: true, slot: 1, room: await roomState(c.env, code) }, 201);
}
async function listRooms(c) {
  const q = c.url.searchParams;
  const game = q.get('game') ? gameOf(q.get('game')) : null;
  const t = now();
  const rows = (await c.env.DB.prepare(`SELECT r.code, r.game, r.difficulty, r.checkpoint, r.created_at, u.username AS host,
      (SELECT COUNT(*) FROM room_players p WHERE p.room_code = r.code AND p.last_seen > ?) AS players
      FROM rooms r JOIN users u ON u.id = r.host_id
      WHERE r.status = 'lobby' AND r.is_public = 1 AND r.updated_at > ?${game ? ' AND r.game = ?' : ''} ORDER BY r.created_at DESC LIMIT 30`)
    .bind(t - ROOM_IDLE_MS, t - 30 * 60 * 1000, ...(game ? [game] : [])).all()).results;
  return json({ ok: true, rooms: rows.filter((r) => r.players > 0 && r.players < 2) });
}
async function joinRoom(c) {
  const u = need(c.user);
  const b = await body(c.req);
  const code = String(c.params.code).toUpperCase();
  await dropIdle(c.env, code);
  const room = await c.env.DB.prepare('SELECT * FROM rooms WHERE code = ?').bind(code).first();
  if (!room || room.status === 'closed') throw new ApiError(404, 'unknown_room', 'No open room with that code.');
  const mine = await c.env.DB.prepare('SELECT slot FROM room_players WHERE room_code = ? AND user_id = ?').bind(code, u.id).first();
  if (mine) return json({ ok: true, slot: mine.slot, room: await roomState(c.env, code) });
  if (room.status !== 'lobby') throw new ApiError(409, 'room_started', 'That game has already started.');
  const taken = (await c.env.DB.prepare('SELECT slot FROM room_players WHERE room_code = ?').bind(code).all()).results.map((r) => r.slot);
  if (taken.length >= room.max_players) throw new ApiError(409, 'room_full', 'That room is full.');
  await leaveOtherRooms(c.env, u.id);
  let slot = 1; while (taken.includes(slot)) slot++;
  await c.env.DB.prepare('INSERT INTO room_players (room_code, user_id, slot, platform, ready, last_seen) VALUES (?, ?, ?, ?, 0, ?)')
    .bind(code, u.id, slot, platformOf(b.platform || u.platform), now()).run();
  await c.env.DB.prepare('UPDATE rooms SET updated_at = ? WHERE code = ?').bind(now(), code).run();
  return json({ ok: true, slot, room: await roomState(c.env, code) });
}
async function getRoom(c) {
  const code = String(c.params.code).toUpperCase();
  if (c.user) {   // a member polling the lobby counts as being there
    await c.env.DB.prepare('UPDATE room_players SET last_seen = ? WHERE room_code = ? AND user_id = ?').bind(now(), code, c.user.id).run();
  }
  await dropIdle(c.env, code);
  const s = await roomState(c.env, code);
  if (!s) throw new ApiError(404, 'unknown_room', 'No room with that code.');
  return json({ ok: true, room: s });
}
async function setReady(c) {
  const m = await myRoom(c, c.params.code);
  const b = await body(c.req);
  if (m.status !== 'lobby') throw new ApiError(409, 'room_started', 'The game has already started.');
  await c.env.DB.prepare('UPDATE room_players SET ready = ? WHERE room_code = ? AND user_id = ?').bind(b.ready === false ? 0 : 1, m.code, m.user.id).run();
  return json({ ok: true, room: await roomState(c.env, m.code) });
}
async function startRoom(c) {
  const m = await myRoom(c, c.params.code);
  if (!m.isHost) throw new ApiError(403, 'not_host', 'Only the host starts the game.');
  if (m.status !== 'lobby') throw new ApiError(409, 'room_started', 'The game has already started.');
  const ps = (await c.env.DB.prepare('SELECT ready FROM room_players WHERE room_code = ?').bind(m.code).all()).results;
  if (ps.length < 2) throw bad('need_players', 'Co-op needs a second player.');
  if (!ps.every((p) => p.ready)) throw bad('not_ready', 'Every player must be ready.');
  const t = now();
  await c.env.DB.prepare("UPDATE rooms SET status = 'playing', started_at = ?, updated_at = ? WHERE code = ?").bind(t, t, m.code).run();
  await c.env.DB.prepare('DELETE FROM coop_inputs WHERE room_code = ?').bind(m.code).run();
  return json({ ok: true, room: await roomState(c.env, m.code) });
}
async function leaveRoom(c) {
  const m = await myRoom(c, c.params.code);
  await c.env.DB.prepare('DELETE FROM room_players WHERE room_code = ? AND user_id = ?').bind(m.code, m.user.id).run();
  await dropIdle(c.env, m.code);
  return json({ ok: true });
}
// Lockstep relay: each client sends its own input word for each game tick, and reads the other players'.
// A client simulates tick T only when it has every player's input for T; inputs are sent input_delay ticks ahead.
async function pushInputs(c) {
  const m = await myRoom(c, c.params.code);
  if (m.status !== 'playing') throw new ApiError(409, 'not_playing', 'The game has not started.');
  const b = await body(c.req);
  const from = intIn(b.from_tick, 0, 10_000_000, 'from_tick');
  const bits = Array.isArray(b.bits) ? b.bits : null;
  if (!bits || bits.length === 0 || bits.length > MAX_INPUT_BATCH) throw bad('bad_bits', `bits: 1-${MAX_INPUT_BATCH} input words.`);
  if (!bits.every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff)) throw bad('bad_bits', 'Input words are 32-bit unsigned integers.');
  const stmt = c.env.DB.prepare('INSERT OR IGNORE INTO coop_inputs (room_code, slot, tick, bits) VALUES (?, ?, ?, ?)');
  await c.env.DB.batch(bits.map((v, i) => stmt.bind(m.code, m.slot, from + i, v)));
  const last = from + bits.length - 1;
  if (last % 100 < bits.length) {   // now and then, forget ticks everyone has long since played
    await c.env.DB.prepare('DELETE FROM coop_inputs WHERE room_code = ? AND tick < ?').bind(m.code, last - INPUT_KEEP_TICKS).run();
  }
  await c.env.DB.prepare('UPDATE rooms SET updated_at = ? WHERE code = ?').bind(now(), m.code).run();
  return json({ ok: true, slot: m.slot, stored_to: last });
}
async function pullInputs(c) {
  const m = await myRoom(c, c.params.code);
  const since = Math.max(0, parseInt(c.url.searchParams.get('since') || '0', 10) || 0);
  const rows = (await c.env.DB.prepare('SELECT slot, tick, bits FROM coop_inputs WHERE room_code = ? AND slot != ? AND tick >= ? ORDER BY tick LIMIT 400')
    .bind(m.code, m.slot, since).all()).results;
  const slots = {};
  for (const r of rows) (slots[r.slot] ??= []).push([r.tick, r.bits]);
  const st = await roomState(c.env, m.code);
  return json({ ok: true, status: st.status, players: st.players.map((p) => ({ slot: p.slot, username: p.username })), inputs: slots });
}

// ---------------------------------------------------------------- info
async function health(c) {
  let db = 'ok';
  try { await c.env.DB.prepare('SELECT COUNT(*) AS n FROM users').first(); } catch (e) { db = 'error'; }
  return json({ ok: db === 'ok', service: 'hobo-online-api', version: c.env.SERVICE_VERSION || 'dev', games: Object.keys(GAMES).length, db, time: now() }, db === 'ok' ? 200 : 503);
}
function games() {
  return json({ ok: true, games: Object.entries(GAMES).map(([id, g]) => ({ id, title: g.title, checkpoints: g.checkpoints })), categories: CATEGORIES, difficulties: DIFFICULTIES, platforms: PLATFORMS });
}

const HOME_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hobo Online | speedrun leaderboards</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#1d1b22;color:#eee}main{max-width:760px;margin:0 auto;padding:24px 16px}
h1{font-size:26px;margin:0 0 4px}p{color:#aaa;margin:0 0 16px}select{font:inherit;padding:6px 8px;margin:0 8px 12px 0;background:#2b2833;color:#eee;border:1px solid #444;border-radius:6px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid #333;font-variant-numeric:tabular-nums}th{color:#aaa;font-weight:500;font-size:13px}
td.t{font-weight:600}.empty{color:#888;padding:16px 8px}
</style></head><body><main>
<h1>Hobo Online</h1><p>Speedrun leaderboards for the Hobo 1–7 Windows and Nintendo 3DS ports.</p>
<select id="g"></select><select id="d"><option value="easy">Easy</option><option value="normal" selected>Normal</option><option value="hard">Hard</option></select><select id="c"><option value="any">Solo</option><option value="coop">Co-op</option></select><select id="p"><option value="">All platforms</option><option value="windows">Windows</option><option value="3ds">3DS</option></select>
<table><thead><tr><th>#</th><th>Player</th><th>Time</th><th>Platform</th><th>Date</th></tr></thead><tbody id="b"></tbody></table>
</main><script>
const $=(i)=>document.getElementById(i);
const fmt=(ms)=>{const m=Math.floor(ms/60000),s=Math.floor(ms/1000)%60,x=ms%1000;return m+':'+String(s).padStart(2,'0')+'.'+String(x).padStart(3,'0')};
fetch('/v1/games').then(r=>r.json()).then(j=>{for(const g of j.games){$('g').add(new Option(g.title,g.id))}load()});
async function load(){const q=new URLSearchParams({difficulty:$('d').value,category:$('c').value,limit:'50'});if($('p').value)q.set('platform',$('p').value);
const j=await (await fetch('/v1/leaderboards/'+$('g').value+'?'+q)).json();const b=$('b');b.replaceChildren();
if(!j.entries||!j.entries.length){const tr=b.insertRow(),td=tr.insertCell();td.colSpan=5;td.className='empty';td.textContent='No runs yet.';return}
for(const e of j.entries){const tr=b.insertRow();tr.insertCell().textContent=e.rank;tr.insertCell().textContent=e.username;const t=tr.insertCell();t.className='t';t.textContent=fmt(e.time_ms);tr.insertCell().textContent=e.platform==='3ds'?'3DS':'Windows';tr.insertCell().textContent=new Date(e.finished_at).toLocaleDateString()}}
for(const i of ['g','d','c','p'])$(i).onchange=load;
</script></body></html>`;
function home() { return new Response(HOME_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }); }

// ---------------------------------------------------------------- router
const ROUTES = [
  ['GET', '/', home],
  ['GET', '/health', health],
  ['GET', '/v1/games', games],
  ['POST', '/v1/auth/register', register],
  ['POST', '/v1/auth/login', login],
  ['POST', '/v1/auth/logout', logout],
  ['GET', '/v1/me', me],
  ['POST', '/v1/runs/start', startRun],
  ['POST', '/v1/runs/:id/finish', finishRun],
  ['POST', '/v1/runs/:id/abandon', abandonRun],
  ['GET', '/v1/runs/:id', getRun],
  ['GET', '/v1/leaderboards/:game', leaderboard],
  ['GET', '/v1/users/:name/runs', userRuns],
  ['GET', '/v1/coop/rooms', listRooms],
  ['POST', '/v1/coop/rooms', createRoom],
  ['GET', '/v1/coop/rooms/:code', getRoom],
  ['POST', '/v1/coop/rooms/:code/join', joinRoom],
  ['POST', '/v1/coop/rooms/:code/ready', setReady],
  ['POST', '/v1/coop/rooms/:code/start', startRoom],
  ['POST', '/v1/coop/rooms/:code/leave', leaveRoom],
  ['POST', '/v1/coop/rooms/:code/inputs', pushInputs],
  ['GET', '/v1/coop/rooms/:code/inputs', pullInputs],
].map(([method, path, fn]) => [method, new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '/?$'), fn]);

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    let pathMatched = false;
    for (const [method, re, fn] of ROUTES) {
      const m = url.pathname.match(re);
      if (!m) continue;
      pathMatched = true;
      if (method !== req.method) continue;
      try {
        const c = { req, env, url, params: m.groups || {}, user: await currentUser(req, env) };
        return await fn(c);
      } catch (e) {
        if (e instanceof ApiError) return json({ ok: false, error: e.code, message: e.message }, e.status);
        console.error(e);
        return json({ ok: false, error: 'server_error' }, 500);
      }
    }
    return json({ ok: false, error: pathMatched ? 'method_not_allowed' : 'not_found' }, pathMatched ? 405 : 404);
  },
};
