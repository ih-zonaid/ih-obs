-- ihobs sync server: accounts and learner events.
-- The server stores study progress only: ids and schedules. It never sees a
-- document or an authored sidecar.

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  -- "pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>"
  password    TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
  -- SHA-256 of the bearer token; the token itself is never stored.
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Append-only. `seq` is the pull cursor and nothing else; which event wins for
-- a card is decided on the client by `at`.
CREATE TABLE events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  deck        TEXT NOT NULL,
  mark        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  grade       TEXT,
  at          INTEGER NOT NULL,
  device      TEXT NOT NULL,
  row         TEXT,
  received_at INTEGER NOT NULL,
  -- Per user, not global: import ids are derived from file content, so two
  -- accounts importing the same shared file must not collide.
  UNIQUE (user_id, id)
);
CREATE INDEX events_user_seq ON events(user_id, seq);
