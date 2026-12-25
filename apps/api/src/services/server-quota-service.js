/* server-quota-service.js - per-user daily allowance for AI work that runs on the server's own provider key.

   What:  one token bucket per user and task (notes, smart, assistant). A bucket holds up to `limit` tokens and
          refills continuously at `limit` tokens per 24 h, so a user who spends one note gets it back after
          24 h / limit, not at midnight. State lives in the SQLite `server_quota` table (sql/010_server_quota.sql)
          and survives restarts; a missing row is a full bucket.
   Who pays: only requests without the user's own key (no X-AQ-AI-Key header) spend tokens, and only when a model
          call really starts: the services reserve a token before calling the worker and give it back when the
          answer was a cache hit, an already running job or an error. A limit of 0 means unlimited.
   Empty bucket: 429 {error, code: "server_quota_exhausted", task, retryAfterSec} plus a Retry-After header.
   How it fits: created in app.js; routes/notes.js, smart.js and assistant.js build a meter() per request;
          routes/quota.js reports snapshot().
   Read next: routes/quota.js */
import { HttpError } from "../utils/http-errors.js";
import { tx } from "../db/database.js";

/** The tasks that have a bucket, in display order. */
export const QUOTA_TASKS = ["notes", "smart", "assistant"];

const DAY_MS = 24 * 3_600_000;

/** What a meter looks like when nothing is counted (own key, or no limit). */
export const FREE_METER = Object.freeze({ reserve() {}, refund() {} });

/**
 * Builds the server-key quota.
 *
 * @param {object} deps
 * @param {import("node:sqlite").DatabaseSync} deps.db
 * @param {{notes: number, smart: number, assistant: number}} deps.limits  tokens per 24 h per task (0 = unlimited)
 * @param {() => number} [deps.clock]  current time in ms (tests move it forward)
 * @returns {{ meter: Function, snapshot: Function }}
 */
export function createServerQuota({ db, limits, clock = Date.now }) {
  const read = db.prepare("SELECT tokens, updated_at FROM server_quota WHERE user_id = ? AND task = ?");
  const write = db.prepare(
    `INSERT INTO server_quota (user_id, task, tokens, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, task) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`
  );

  /** The bucket level right now, with the refill since it was last written applied. */
  function level(userId, task, limit, now) {
    const row = read.get(userId, task);
    if (!row) return limit;
    const refilled = row.tokens + (Math.max(0, now - row.updated_at) * limit) / DAY_MS;
    return Math.min(limit, refilled);
  }

  /** Seconds until the bucket holds one whole token again (0 when it already does). */
  function secondsToNext(tokens, limit) {
    if (tokens >= 1) return 0;
    return Math.max(1, Math.ceil(((1 - tokens) * DAY_MS) / limit / 1000));
  }

  /**
   * Takes one token or throws the 429 that tells the user when the next one arrives.
   *
   * @throws {HttpError} 429 code "server_quota_exhausted"
   */
  function take(userId, task, limit) {
    const now = clock();
    const tokens = tx(db, () => {
      const t = level(userId, task, limit, now);
      if (t >= 1) write.run(userId, task, t - 1, now);
      return t;
    });
    if (tokens >= 1) return;
    const retryAfterSec = secondsToNext(tokens, limit);
    throw new HttpError(429, `You have used today's free ${LABELS[task]} on the server's AI key.`, {
      code: "server_quota_exhausted",
      retryAfter: retryAfterSec,
      details: { task, retryAfterSec }
    });
  }

  /** Gives one token back (never above the limit). */
  function give(userId, task, limit) {
    const now = clock();
    tx(db, () => write.run(userId, task, Math.min(limit, level(userId, task, limit, now) + 1), now));
  }

  /**
   * The meter for one request: reserve() takes a token before the worker is called, refund() returns it when
   * no new model call was started. Free when the user sent their own key or the task has no limit.
   *
   * @param {number} userId
   * @param {"notes" | "smart" | "assistant"} task
   * @param {{apiKey: string | null}} keys  from the request headers
   * @returns {{ reserve: () => void, refund: () => void }}
   */
  function meter(userId, task, keys) {
    const limit = limits[task] || 0;
    if (keys.apiKey || !limit) return FREE_METER;
    let held = false;
    return {
      reserve() {
        if (held) return;
        take(userId, task, limit);
        held = true;
      },
      refund() {
        if (!held) return;
        held = false;
        give(userId, task, limit);
      }
    };
  }

  /**
   * The user's server-key buckets for GET /ai/quota.
   *
   * @param {number} userId
   * @returns {{ tasks: Record<string, {capacity: number, unlimited: boolean, remaining: number | null,
   *            nextTokenInSec: number, fullInSec: number}>, periodSec: number }}
   */
  function snapshot(userId) {
    const now = clock();
    const tasks = {};
    for (const task of QUOTA_TASKS) {
      const limit = limits[task] || 0;
      if (!limit) {
        tasks[task] = { capacity: 0, unlimited: true, remaining: null, nextTokenInSec: 0, fullInSec: 0 };
        continue;
      }
      const tokens = level(userId, task, limit, now);
      tasks[task] = {
        capacity: limit,
        unlimited: false,
        remaining: Math.floor(tokens),
        nextTokenInSec: tokens >= limit ? 0 : secondsToNext(tokens - Math.floor(tokens), limit),
        fullInSec: Math.ceil(((limit - tokens) * DAY_MS) / limit / 1000)
      };
    }
    return { tasks, periodSec: DAY_MS / 1000 };
  }

  return { meter, snapshot };
}

/** Words for the 429 message. */
const LABELS = { notes: "notes", smart: "smart arranges", assistant: "assistant questions" };
