-- Token buckets for AI work on the server's own provider key: one row per user and task (notes, smart,
-- assistant). tokens is fractional because the bucket refills continuously; updated_at is the time in ms at
-- which tokens was last computed. A missing row means a full bucket.
-- Applied by src/db/database.js; used by src/services/server-quota-service.js.

CREATE TABLE server_quota (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  tokens REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, task)
);
