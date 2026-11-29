-- Local-first user data. Each user's playlists, progress, notes and AI keys move into their own browser at the
-- next sign-in; the server keeps only the account and the session. migrated_at records when that move finished
-- (the user's rows are deleted in the same transaction by src/services/migration-service.js).
-- Nothing is dropped here: users who have not come back keep their rows until a later migration removes them.
-- Applied by src/db/database.js.

ALTER TABLE users ADD COLUMN migrated_at TEXT;
