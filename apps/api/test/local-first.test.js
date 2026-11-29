/* local-first.test.js - retired routes answer 410 moved_to_browser; the one-time migration exports a user's rows
   (gzip, keys included) and deletes them only when the browser's counts match.
   Read next: src/services/migration-service.js */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { startApp, startMockPython, VID, JOB } from "./helpers.js";

test("retired routes: 410 {code: moved_to_browser}; the key test route stays live", async () => {
  const t = await startApp();
  try {
    for (const [m, p] of [
      ["GET", "/api/v1/notes"],
      ["GET", "/api/v1/playlists"],
      ["POST", "/api/v1/playlists"],
      ["GET", "/api/v1/playlists/abc"],
      ["DELETE", "/api/v1/playlists/abc"],
      ["POST", "/api/v1/playlists/abc/videos"],
      ["PUT", "/api/v1/playlists/abc/videos/order"],
      ["DELETE", `/api/v1/playlists/abc/videos/${VID(1)}`],
      ["GET", "/api/v1/playlists/abc/smart"],
      ["POST", "/api/v1/playlists/abc/smart"],
      ["GET", "/api/v1/progress"],
      ["PUT", `/api/v1/progress/${VID(1)}`],
      ["POST", "/api/v1/sync/import"],
      ["GET", "/api/v1/ai"],
      ["PUT", "/api/v1/ai/keys/groq"],
      ["DELETE", "/api/v1/ai/keys/groq"],
      ["PUT", "/api/v1/ai/tasks/notes"]
    ]) {
      const r = await t.call(m, p, m === "GET" || m === "DELETE" ? undefined : {});
      assert.equal(r.status, 410, `${m} ${p}`);
      assert.equal(r.json.code, "moved_to_browser");
    }
    assert.notEqual((await t.post("/api/v1/ai/keys/groq/test")).status, 410);
  } finally {
    await t.close();
  }
});

/** Seeds the local user (id 1) with one of everything; returns the playlist pk. */
async function seed(t) {
  const db = t.db;
  for (const n of [1, 2]) db.prepare("INSERT INTO videos (id) VALUES (?)").run(VID(n));
  const pk = Number(
    db
      .prepare(
        "INSERT INTO playlists (user_id, slug, name, description, source_list_id, created_at, updated_at) VALUES (1, 'old', 'Old', 'd', 'PLabcdefghij', 'c', 'u')"
      )
      .run().lastInsertRowid
  );
  db.prepare(
    "INSERT INTO playlist_videos (playlist_pk, video_id, title, position, added_at) VALUES (?, ?, 'V1', 0, 'x')"
  ).run(pk, VID(1));
  db.prepare(
    "INSERT INTO watch_progress (user_id, video_id, pos_sec, dur_sec, done, updated_ms) VALUES (1, ?, 10, 60, 1, 0)"
  ).run(VID(1));
  for (const [n, status] of [
    [1, "done"],
    [2, "done"],
    [3, "error"]
  ]) {
    db.prepare(
      "INSERT INTO notes_jobs (user_id, video_id, job_id, status, created_at, updated_at) VALUES (1, ?, ?, ?, 'x', 'x')"
    ).run(VID(n === 3 ? 1 : n), JOB(n), status);
  }
  db.prepare(
    "INSERT INTO smart_runs (playlist_pk, fingerprint, status, result_json, provider, model, created_at, updated_at) VALUES (?, 'f', 'done', '{\"order\":[1]}', 'gemini', 'g', 'x', 'y')"
  ).run(pk);
  db.prepare(
    "INSERT INTO ai_task_providers (user_id, task, provider, updated_at) VALUES (1, 'notes', 'groq', 'x')"
  ).run();
  return pk;
}

const exportJson = async (t, headers = {}) => {
  const res = await fetch(t.base + "/api/v1/migration/export", { headers });
  return { res, data: res.ok ? JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer()))) : await res.json() };
};

test("migration: pending -> export (gzip, no-store) -> mismatched counts delete nothing -> matching counts delete all", async () => {
  const py = await startMockPython();
  const t = await startApp({ py });
  try {
    assert.equal((await t.get("/api/v1/auth/status")).json.migration, "none");
    const pk = await seed(t);
    py.state.oldNotes.set(JOB(1), { meta: { title: "n1" }, sections: [] }); // JOB(2)'s files are gone
    assert.equal((await t.get("/api/v1/auth/status")).json.migration, "pending");

    const { res, data } = await exportJson(t);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/gzip");
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(data.version, 1);
    assert.equal(data.userId, 1);
    assert.deepEqual(data.playlists[0].videos, [
      { videoId: VID(1), title: "V1", channel: "", durationSec: 0, position: 0 }
    ]);
    assert.equal(data.playlists[0].id, `s${pk}`);
    assert.equal(data.playlists[0].youtubePlaylistId, "PLabcdefghij");
    assert.deepEqual(data.progress[0], {
      videoId: VID(1),
      positionSec: 10,
      durationSec: 60,
      completed: true,
      updatedAt: new Date(0).toISOString()
    });
    assert.deepEqual(data.notes, [{ videoId: VID(1), language: "en", notes: { meta: { title: "n1" }, sections: [] } }]);
    assert.deepEqual(data.smartRuns[0].result, { order: [1] });
    assert.deepEqual(data.taskProviders, { notes: "groq" });
    assert.deepEqual(data.aiKeys, []);

    const wrong = await t.post("/api/v1/migration/complete", {
      counts: { playlists: 1, progress: 1, notes: 2, aiKeys: 0 }
    });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.json.code, "migration_mismatch");
    assert.deepEqual(wrong.json.expected, { playlists: 1, progress: 1, notes: 1, aiKeys: 0 });
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM playlists").get().n, 1);
    assert.equal((await t.post("/api/v1/migration/complete", { counts: { playlists: "1" } })).status, 400);

    const ok = await t.post("/api/v1/migration/complete", {
      counts: { playlists: 1, progress: 1, notes: 1, aiKeys: 0 }
    });
    assert.deepEqual(ok.json, { ok: true });
    for (const tb of [
      "playlists",
      "playlist_videos",
      "watch_progress",
      "notes_jobs",
      "smart_runs",
      "ai_task_providers"
    ])
      assert.equal(t.db.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n, 0, tb);
    assert.ok(t.db.prepare("SELECT migrated_at FROM users WHERE id = 1").get().migrated_at);
    assert.equal((await t.get("/api/v1/auth/status")).json.migration, "none");
  } finally {
    await t.close();
    await py.close();
  }
});

test("migration: a failing worker stops the export (503) so no notes are lost; keys need a secure transport", async () => {
  const py = await startMockPython();
  const t = await startApp({ py });
  try {
    await seed(t);
    py.state.oldNotesDown = true;
    assert.equal((await exportJson(t)).res.status, 503);
    py.state.oldNotesDown = false;
    const insecure = await exportJson(t, { "x-forwarded-proto": "http" });
    assert.equal(insecure.res.status, 400);
    assert.equal(insecure.data.code, "insecure_transport");
    assert.equal((await exportJson(t, { "x-forwarded-proto": "https" })).res.status, 200);
  } finally {
    await t.close();
    await py.close();
  }
});
