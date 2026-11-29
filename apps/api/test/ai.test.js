/* ai.test.js - POST /ai/keys/:provider/test (key in a header, nothing stored) and the rule that a key never
   reaches the request log, the dev tracker or its log files. Read next: src/utils/ai-key-headers.js */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startApp, startMockPython, VID, FAKE_KEY } from "./helpers.js";

test("key test: the header key is tested by the worker, only last4 comes back, nothing is stored", async () => {
  const py = await startMockPython();
  const t = await startApp({ py });
  try {
    const ok = await t.post("/api/v1/ai/keys/groq/test", undefined, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { provider: "groq", connected: true, last4: FAKE_KEY.slice(-4), status: "ok" });
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.deepEqual(py.state.keyTests[0], { provider: "groq", api_key: FAKE_KEY });
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM ai_keys").get().n, 0);

    const badKey = FAKE_KEY.replace("FAKE", "BAD0");
    const failing = await t.post("/api/v1/ai/keys/groq/test", undefined, { "x-aq-ai-key": badKey });
    assert.equal(failing.json.status, "failing");
    assert.equal(failing.json.kind, "invalid");
    assert.ok(!failing.text.includes(badKey)); // the worker's message quoted it; it is scrubbed

    assert.equal((await t.post("/api/v1/ai/keys/groq/test")).status, 400); // no key
    assert.equal((await t.post("/api/v1/ai/keys/nope/test", undefined, { "x-aq-ai-key": FAKE_KEY })).status, 400);
  } finally {
    await t.close();
    await py.close();
  }
  const offline = await startApp();
  try {
    const r = await offline.post("/api/v1/ai/keys/groq/test", undefined, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(r.status, 502);
  } finally {
    await offline.close();
  }
});

test("a fake key sent on every key route never appears in the console, the tracker or its log files", async () => {
  const py = await startMockPython();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aq-keylog-"));
  const t = await startApp({ py, overrides: { log: true, devTools: true, devLogDir: dir } });
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(" "));
  const h = { "x-aq-ai-key": FAKE_KEY, "x-aq-groq-key": FAKE_KEY.replace("FAKE", "GROQ") };
  try {
    await t.post(`/api/v1/notes/${VID(1)}`, {}, h);
    await t.get(`/api/v1/notes/${VID(1)}`, h);
    await t.post("/api/v1/smart", { playlist: { title: "x", videos: [{ videoId: VID(1) }, { videoId: VID(2) }] } }, h);
    await t.post("/api/v1/ai/ask", { question: "q", context: [{ videoId: VID(1), title: "t", notes: {} }] }, h);
    await t.post("/api/v1/ai/keys/groq/test", undefined, h);
    await t.post(`/api/v1/notes/${VID(2)}`, {}, { ...h, "x-forwarded-proto": "http" }); // refused
    await t.app.locals.tracker.log.flush();
  } finally {
    Object.assign(console, orig);
  }
  try {
    assert.ok(
      lines.some((l) => l.startsWith("POST /api/v1/notes/")),
      "the request logger was on"
    );
    const tracker = JSON.stringify([
      ...t.app.locals.tracker.requests.since(0, 1e6),
      ...t.app.locals.tracker.events.since(0, 1e6)
    ]);
    const files = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
    const everything = [lines.join("\n"), tracker, ...files].join("\n");
    for (const key of [FAKE_KEY, h["x-aq-groq-key"], "FAKEKEY", "GROQKEY"]) assert.ok(!everything.includes(key), key);
  } finally {
    await t.close();
    await py.close();
  }
});
