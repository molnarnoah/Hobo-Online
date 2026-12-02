-- Hobo Online: accounts, speedruns, co-op rooms. Safe to apply more than once.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,          -- lower-cased, for uniqueness and lookup
  pass_hash TEXT NOT NULL,
  pass_salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- A speedrun: started on the server (so the server clock bounds the time), finished once with the in-game time.
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game TEXT NOT NULL,
  category TEXT NOT NULL,                     -- any | coop
  difficulty TEXT NOT NULL,                   -- easy | normal | hard
  platform TEXT NOT NULL,                     -- windows | 3ds
  client_version TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,                       -- running | finished | rejected | abandoned
  time_ms INTEGER,
  splits TEXT,                                -- JSON array of checkpoint times in ms
  reject_reason TEXT,
  room_code TEXT,                             -- co-op runs: the room both players were in
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_board ON runs(game, category, difficulty, status, time_ms);
CREATE INDEX IF NOT EXISTS runs_user ON runs(user_id, game);

-- Online co-op: a room, its players, and the input relay (lockstep, one input word per player per game tick).
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  game TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  checkpoint INTEGER NOT NULL DEFAULT 0,
  host_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,                       -- lobby | playing | closed
  max_players INTEGER NOT NULL DEFAULT 2,
  input_delay INTEGER NOT NULL DEFAULT 4,     -- ticks of input delay (25 ticks = 1 s)
  seed INTEGER NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER
);
CREATE INDEX IF NOT EXISTS rooms_open ON rooms(status, game, updated_at);

CREATE TABLE IF NOT EXISTS room_players (
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL,                      -- 1 = host (player 1), 2 = guest
  platform TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (room_code, user_id)
);

CREATE TABLE IF NOT EXISTS coop_inputs (
  room_code TEXT NOT NULL,
  slot INTEGER NOT NULL,
  tick INTEGER NOT NULL,
  bits INTEGER NOT NULL,
  PRIMARY KEY (room_code, slot, tick)
);
