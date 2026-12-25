/* smart.test.js - POST /smart and GET /smart/:jobId: the playlist comes in the body, the key in a header,
   the worker tracks the run. Read next: src/services/smart-service.js */
import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp, startMockPython, VID, FAKE_KEY } from "./helpers.js";

const playlist = (n = 3) => ({
  title: "Algebra",
  videos: Array.from({ length: n }, (_, i) => ({ videoId: VID(i + 1), title: `L${i + 1}`, durationSec: 60 }))
});

async function setup() {
  const py = await startMockPython();
  const t = await startApp({ py, overrides: { pySmartProvider: "gemini", pySmartModel: "gem-x" } });
  return { py, t, done: async () => (await t.close(), await py.close()) };
}

test("start -> poll -> ready: the playlist and key go to the worker, nothing is stored", async () => {
  const { py, t, done } = await setup();
  try {
    const r = await t.post("/api/v1/smart", { playlist: playlist() }, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(r.status, 202);
    assert.equal(r.json.state, "queued");
    assert.match(r.json.jobId, /^[a-f0-9]{32}$/);
    assert.match(r.json.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const body = py.state.smartBodies[0];
    assert.equal(body.name, "Algebra");
    assert.equal("goal" in body, false);
    assert.equal(body.provider, "gemini");
    assert.equal(body.model, "gem-x");
    assert.equal(body.api_key, FAKE_KEY);
    assert.deepEqual(body.videos[0], { id: VID(1), title: "L1", channel: "", duration_sec: 60 });
    assert.ok(!r.text.includes(FAKE_KEY));

    assert.equal((await t.get(`/api/v1/smart/${r.json.jobId}`)).json.state, "running");
    Object.assign(py.state.smartJobs.get(r.json.jobId), {
      status: "done",
      result: { order: [VID(2)] },
      usage: { t: 1 }
    });
    const ready = await t.get(`/api/v1/smart/${r.json.jobId}`);
    assert.equal(ready.json.state, "ready");
    assert.deepEqual(ready.json.result, { order: [VID(2)] });
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM smart_runs").get().n, 0);
  } finally {
    await done();
  }
});

test("another provider uses the worker's default model; 2-20 videos; bad ids; 409 without any key", async () => {
  const { py, t, done } = await setup();
  try {
    py.state.serverKeys.gemini = false; // set before the first lookup: server-key flags are cached
    await t.post("/api/v1/smart", { playlist: playlist(), provider: "groq" });
    assert.equal("model" in py.state.smartBodies[0], false);
    assert.equal((await t.post("/api/v1/smart", { playlist: playlist(1) })).status, 422);
    assert.equal((await t.post("/api/v1/smart", { playlist: playlist(21) })).status, 422);
    assert.equal(
      (await t.post("/api/v1/smart", { playlist: { title: "x", videos: [{ videoId: "no" }] } })).status,
      400
    );
    assert.equal((await t.get("/api/v1/smart/nope")).status, 400);
    const r = await t.post("/api/v1/smart", { playlist: playlist() });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "ai_key_required");
    assert.equal(py.state.smartBodies.length, 1);
  } finally {
    await done();
  }
});

test("a job the worker lost is an 'interrupted' error; busy is 429", async () => {
  const { py, t, done } = await setup();
  try {
    const r = await t.get("/api/v1/smart/" + "c".repeat(32));
    assert.equal(r.json.state, "error");
    assert.match(r.json.error, /interrupted/);
    py.state.busy = true;
    assert.equal((await t.post("/api/v1/smart", { playlist: playlist() })).status, 429);
  } finally {
    await done();
  }
});

test("an optional goal is trimmed, checked and sent; the worker's goal comes back unchanged", async () => {
  const { py, t, done } = await setup();
  try {
    const key = { "x-aq-ai-key": FAKE_KEY };
    const r = await t.post("/api/v1/smart", { playlist: playlist(), goal: "  Pass the algebra exam  " }, key);
    assert.equal(r.status, 202);
    assert.equal(py.state.smartBodies[0].goal, "Pass the algebra exam");
    assert.equal(py.state.smartBodies[0].name, "Algebra");
    const plain = await t.post("/api/v1/smart", { playlist: playlist(), goal: "   " }, key);
    assert.equal("goal" in py.state.smartBodies[1], false);
    assert.notEqual(plain.json.fingerprint, r.json.fingerprint);
    assert.equal((await t.post("/api/v1/smart", { playlist: playlist(), goal: "x".repeat(120) }, key)).status, 202);
    for (const goal of ["x".repeat(121), 42, { a: 1 }]) {
      const bad = await t.post("/api/v1/smart", { playlist: playlist(), goal }, key);
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, "invalid_goal");
    }
    assert.equal(py.state.smartBodies.length, 3);

    Object.assign(py.state.smartJobs.get(r.json.jobId), {
      status: "done",
      goal: "Pass the algebra exam",
      result: {
        order: [VID(1)],
        goal: "Pass the algebra exam",
        goal_source: "request",
        playlist_name: "Algebra",
        stats: { videos_without_transcript: 1, videos_with_notes: 2 }
      }
    });
    const ready = await t.get(`/api/v1/smart/${r.json.jobId}`);
    assert.equal(ready.json.goal, "Pass the algebra exam");
    assert.equal(ready.json.result.goal_source, "request");
    assert.equal(ready.json.result.playlist_name, "Algebra");
    assert.deepEqual(ready.json.result.stats, { videos_without_transcript: 1, videos_with_notes: 2 });
  } finally {
    await done();
  }
});
