/* assistant.test.js - POST /ai/ask with the notes in the body: citations only for sent videos, key from a header,
   errors mapped. Read next: src/services/assistant-service.js */
import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp, startMockPython, VID, FAKE_KEY } from "./helpers.js";

const ctx = (n, playlistId = "pl-1") =>
  Array.from({ length: n }, (_, i) => ({
    videoId: VID(i + 1),
    title: `L${i + 1}`,
    notes: { sections: [] },
    playlistId
  }));

async function setup() {
  const py = await startMockPython();
  const t = await startApp({ py });
  return { py, t, done: async () => (await t.close(), await py.close()) };
}

test("answers from the sent notes with in-app links; key and notes go to the worker body", async () => {
  const { py, t, done } = await setup();
  try {
    const r = await t.post("/api/v1/ai/ask", { question: "What is x?", context: ctx(2) }, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.json.answer, "From your notes: 2");
    assert.deepEqual(r.json.citations, [
      { videoId: VID(1), title: "L1", heading: "Intro", startSec: 75, url: `#/playlist/pl-1/notes/${VID(1)}?t=75` }
    ]);
    const body = py.state.askBodies[0];
    assert.equal(body.api_key, FAKE_KEY);
    assert.equal(body.provider, "groq");
    assert.deepEqual(body.notes[0], { video_id: VID(1), title: "L1", notes: { sections: [] } });
  } finally {
    await done();
  }
});

test("no notes: found false, no model call; validation; foreign citations are dropped", async () => {
  const { py, t, done } = await setup();
  try {
    const r = await t.post("/api/v1/ai/ask", { question: "q" });
    assert.equal(r.json.found, false);
    assert.equal(py.state.askBodies.length, 0);
    assert.equal((await t.post("/api/v1/ai/ask", { question: "", context: ctx(1) })).status, 400);
    assert.equal((await t.post("/api/v1/ai/ask", { question: "x".repeat(501), context: ctx(1) })).status, 400);
    const tooMany = await t.post("/api/v1/ai/ask", { question: "q", context: ctx(21) });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.json.code, "too_many_notes");
    const asked = py.state.askBodies.length;
    assert.equal(
      (await t.post("/api/v1/ai/ask", { question: "q", context: ctx(20) }, { "x-aq-ai-key": FAKE_KEY })).status,
      200
    );
    assert.equal(py.state.askBodies.at(-1).notes.length, 20);
    assert.equal(py.state.askBodies.length, asked + 1);
    py.state.askAnswer = () => [200, { answer: "a", found: true, citations: [{ video_id: VID(9), start_sec: 1 }] }];
    assert.deepEqual((await t.post("/api/v1/ai/ask", { question: "q", context: ctx(1) })).json.citations, []);
  } finally {
    await done();
  }
});

test("bodies up to 2 MB are accepted; 409 without a key; provider errors become 422 with the key scrubbed", async () => {
  const { py, t, done } = await setup();
  try {
    py.state.serverKeys.groq = false; // set before the first lookup: server-key flags are cached
    const r = await t.post("/api/v1/ai/ask", { question: "q", context: ctx(1) });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "ai_key_required");
    py.state.askAnswer = () => [400, { error: `bad key ${FAKE_KEY}`, kind: "invalid" }];
    const e = await t.post("/api/v1/ai/ask", { question: "q", context: ctx(1) }, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(e.status, 422);
    assert.equal(e.json.kind, "invalid");
    assert.ok(!e.text.includes(FAKE_KEY));
    py.state.askAnswer = () => [200, { answer: "a", found: true, citations: [] }];
    const big = [{ videoId: VID(1), title: "L", notes: { text: "x".repeat(1_500_000) } }];
    const ok = await t.post("/api/v1/ai/ask", { question: "q", context: big }, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(ok.status, 200);
  } finally {
    await done();
  }
});
