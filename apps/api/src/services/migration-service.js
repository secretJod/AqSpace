/* migration-service.js - the one-time move of a user's server-side data into their browser.

   What:  pending(userId)   true while the user still has rows in any user-keyed table;
          exportData(user)  everything the browser needs: playlists (with videos and the latest smart result),
                            progress, finished notes (read from the worker's old job folders), task choices and
                            the saved AI keys (decrypted for this response only);
          complete(user, counts)  recounts; when the browser's counts match, deletes all of the user's rows in one
                            transaction and sets users.migrated_at. When they do not match nothing is deleted.
   Safety: the export holds the user's keys. It is never logged, never cached (no-store) and only sent over a
          secure transport (checked by the route). Notes are not seeded into the shared cache: they were made
          with older prompts and stay private to the user.
   How it fits: routes/migration.js and routes/auth-status.js (the "migration" field) call it.
   Read next: routes/migration.js */
import { HttpError, bad } from "../utils/http-errors.js";
import { JOB_ID_RE, isObj } from "../utils/validate.js";
import { tx } from "../db/database.js";
import { nowIso } from "../utils/time.js";

/** Tables that hold a user's data, with the column that names the owner. smart_runs and playlist_videos hang
    off playlists (ON DELETE CASCADE). */
const USER_TABLES = [
  ["playlists", "user_id"],
  ["watch_progress", "user_id"],
  ["notes_jobs", "user_id"],
  ["ai_keys", "user_id"],
  ["ai_task_providers", "user_id"]
];
/** Counts the browser reports back after writing the export. */
const COUNTED = ["playlists", "progress", "notes", "aiKeys"];
/** Reading old notes files from the worker. */
const NOTES_TIMEOUT_MS = 30_000;

/**
 * Builds the migration service.
 *
 * @param {object} deps
 * @param {import("node:sqlite").DatabaseSync} deps.db
 * @param {object} deps.py  the worker client
 * @param {object} deps.ai  the AI keys service: exportKeys(userId)
 * @returns {{ pending: Function, exportData: Function, complete: Function }}
 */
export function createMigrationService({ db, py, ai }) {
  // -------------------------------------------------------------------------
  // 1. Is there anything left to move?
  // -------------------------------------------------------------------------

  /**
   * True while the user has rows in any user-keyed table (error / expired notes jobs alone do not count).
   *
   * @param {number} userId
   * @returns {boolean}
   */
  function pending(userId) {
    const any = (sql) => !!db.prepare(sql).get(userId);
    return (
      any("SELECT 1 FROM playlists WHERE user_id = ? LIMIT 1") ||
      any("SELECT 1 FROM watch_progress WHERE user_id = ? LIMIT 1") ||
      any("SELECT 1 FROM notes_jobs WHERE user_id = ? AND status = 'done' LIMIT 1") ||
      any("SELECT 1 FROM ai_keys WHERE user_id = ? LIMIT 1") ||
      any("SELECT 1 FROM ai_task_providers WHERE user_id = ? LIMIT 1")
    );
  }

  // -------------------------------------------------------------------------
  // 2. Reading the rows (shapes match the browser's IndexedDB records)
  // -------------------------------------------------------------------------

  /** Browser id of a migrated playlist: "s" + the server's primary key. */
  const browserId = (pk) => `s${pk}`;

  function playlists(userId) {
    const rows = db.prepare("SELECT * FROM playlists WHERE user_id = ? ORDER BY pk").all(userId);
    const videosOf = db.prepare("SELECT * FROM playlist_videos WHERE playlist_pk = ? ORDER BY position");
    const latestSmart = db.prepare(
      "SELECT * FROM smart_runs WHERE playlist_pk = ? AND status = 'done' ORDER BY id DESC LIMIT 1"
    );
    return rows.map((row) => {
      const out = {
        id: browserId(row.pk),
        title: row.name,
        description: row.description || "",
        source: row.source_list_id ? "youtube" : "manual",
        videos: videosOf.all(row.pk).map((v) => ({
          videoId: v.video_id,
          title: v.title,
          channel: v.channel,
          durationSec: v.duration_sec,
          position: v.position
        })),
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
      if (row.source_list_id) out.youtubePlaylistId = row.source_list_id;
      const smart = latestSmart.get(row.pk);
      const result = smart && parse(smart.result_json);
      if (isObj(result))
        out.smart = { result, provider: smart.provider, model: smart.model, createdAt: smart.updated_at };
      return out;
    });
  }

  function progress(userId) {
    return db
      .prepare("SELECT * FROM watch_progress WHERE user_id = ? ORDER BY video_id")
      .all(userId)
      .map((r) => ({
        videoId: r.video_id,
        positionSec: r.pos_sec,
        durationSec: r.dur_sec,
        completed: !!r.done,
        updatedAt: new Date(Number(r.updated_ms)).toISOString()
      }));
  }

  function taskProviders(userId) {
    const out = {};
    for (const r of db.prepare("SELECT task, provider FROM ai_task_providers WHERE user_id = ?").all(userId))
      out[r.task] = r.provider;
    return out;
  }

  /**
   * The user's finished notes, read from the worker's job folders. With `countOnly` only HEAD requests are made.
   * A job whose files are gone (404) is skipped; an unreachable or failing worker stops the export (503), so the
   * browser retries later instead of losing notes.
   */
  async function notes(userId, { countOnly = false } = {}) {
    const rows = db
      .prepare("SELECT job_id, video_id FROM notes_jobs WHERE user_id = ? AND status = 'done' ORDER BY id")
      .all(userId)
      .filter((r) => JOB_ID_RE.test(String(r.job_id || "")));
    const out = [];
    for (const row of rows) {
      const res = await py.raw(`/api/jobs/${row.job_id}/notes.json`, {
        method: countOnly ? "HEAD" : "GET",
        timeout: NOTES_TIMEOUT_MS
      });
      if (res.status === 404) {
        await res.body?.cancel();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new HttpError(503, "Your notes could not be read right now. Try again in a moment.", {
          code: "py_offline"
        });
      }
      if (countOnly) {
        await res.body?.cancel();
        out.push(null);
        continue;
      }
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* unreadable: skipped */
      }
      if (isObj(body)) out.push({ videoId: row.video_id, language: "en", notes: body });
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // 3. Public functions (used by routes/migration.js)
  // -------------------------------------------------------------------------

  /**
   * GET /migration/export - everything of the user's that still lives on the server.
   *
   * @param {{id: number}} user
   * @returns {Promise<object>} {version: 1, userId, playlists, progress, notes, smartRuns, taskProviders, aiKeys}
   * @throws {HttpError} 503 when the worker cannot provide the notes right now
   */
  async function exportData(user) {
    const lists = playlists(user.id);
    return {
      version: 1,
      userId: user.id,
      playlists: lists,
      progress: progress(user.id),
      notes: await notes(user.id),
      smartRuns: lists.filter((p) => p.smart).map((p) => ({ playlistId: p.id, ...p.smart })),
      taskProviders: taskProviders(user.id),
      aiKeys: ai.exportKeys(user.id)
    };
  }

  /** The counts complete() compares, computed the same way the export builds its lists. */
  async function serverCounts(userId) {
    const count = (sql) => Number(db.prepare(sql).get(userId).n);
    return {
      playlists: count("SELECT COUNT(*) AS n FROM playlists WHERE user_id = ?"),
      progress: count("SELECT COUNT(*) AS n FROM watch_progress WHERE user_id = ?"),
      notes: (await notes(userId, { countOnly: true })).length,
      aiKeys: ai.exportKeys(userId).length
    };
  }

  /**
   * POST /migration/complete {counts: {playlists, progress, notes, aiKeys}}. When every count matches what the
   * server would export, deletes all of the user's rows and sets users.migrated_at, in one transaction.
   *
   * @param {{id: number}} user
   * @param {unknown} body
   * @returns {Promise<{ok: true}>}
   * @throws {HttpError} 400 bad body, 409 code "migration_mismatch" {expected} (nothing deleted), 503 worker down
   */
  async function complete(user, body) {
    const counts = isObj(body) && isObj(body.counts) ? body.counts : null;
    if (!counts || !COUNTED.every((k) => Number.isInteger(counts[k]) && counts[k] >= 0))
      throw bad("Send {counts: {playlists, progress, notes, aiKeys}} as whole numbers.");
    const expected = await serverCounts(user.id);
    if (!COUNTED.every((k) => counts[k] === expected[k])) {
      throw new HttpError(409, "The browser did not receive everything. Nothing was deleted; try again.", {
        code: "migration_mismatch",
        details: { expected }
      });
    }
    tx(db, () => {
      for (const [table, column] of USER_TABLES) db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(user.id);
      db.prepare("UPDATE users SET migrated_at = ? WHERE id = ?").run(nowIso(), user.id);
    });
    return { ok: true };
  }

  return { pending, exportData, complete };
}

function parse(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
