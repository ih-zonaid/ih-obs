-- Server-wide values. `epoch` names this database's generation: clients
-- remember it, and when it changes (the database was recreated, or the
-- server starts accepting events it used to reject) they reset their pull
-- cursor and push their whole log again. Bump it with:
--   UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'epoch';
CREATE TABLE meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
INSERT INTO meta (key, value) VALUES ('epoch', lower(hex(randomblob(16))));
