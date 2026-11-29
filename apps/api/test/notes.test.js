/* notes.test.js - /api/v1/notes against a fake worker: shared cache hits stream gzip untouched, misses start one
   job per cache key (shared by every user), keys come from headers, errors map to the contract codes.
   Read next: src/services/notes-service.js */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { startApp, startMockPython, VID, FAKE_KEY, cacheKeyOf, envelope } from "./helpers.js";

async function setup(overrides = {}) {
  const py = await startMockPython();
  const t = await startApp({ py, overrides });
  return { py, t, done: async () => (await t.close(), await py.close()) };
}
const bytes = async (t, method, p, body, headers = {}) => {
  const res = await fetch(t.base + p, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  return { res, buf: Buffer.from(await res.arrayBuffer()) };
};

test("status: none for an unknown video, with the worker's cache key; ids and languages are validated", async () => {
  const { t, done } = await setup();
  try {
    const r = await t.get(`/api/v1/notes/${VID(1)}?lang=PT_br`);
    assert.equal(r.status, 200);
    assert.equal(r.json.state, "none");
    assert.equal(r.json.language, "pt-br");
    assert.equal(r.json.cacheKey, cacheKeyOf(VID(1), "pt-br"));
    assert.equal(r.json.jobId, null);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal((await t.get("/api/v1/notes/short")).status, 400);
    const bad = await t.get(`/api/v1/notes/${VID(1)}?lang=not a lang`);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "invalid_language");
  } finally {
    await done();
  }
});

test("cache hit: GET file and POST stream the stored gzip byte for byte, no Content-Encoding, no key, no job", async () => {
  const { py, t, done } = await setup();
  try {
    const key = py.state.finish(VID(1));
    for (const [method, p] of [
      ["GET", `/api/v1/notes/${VID(1)}/file`],
      ["POST", `/api/v1/notes/${VID(1)}`]
    ]) {
      const { res, buf } = await bytes(t, method, p, method === "POST" ? { provider: "gemini" } : undefined);
      assert.equal(res.status, 200, p);
      assert.equal(res.headers.get("content-type"), "application/gzip");
      assert.equal(res.headers.get("content-encoding"), null);
      assert.equal(res.headers.get("cache-control"), "private, max-age=31536000, immutable");
      assert.equal(res.headers.get("etag"), `"${key}"`);
      assert.equal(res.headers.get("x-aq-notes-key"), key);
      assert.equal(res.headers.get("x-aq-notes-format"), "1");
      assert.deepEqual(buf, envelope(VID(1)));
      assert.equal(JSON.parse(gunzipSync(buf)).cache_key, key);
    }
    assert.equal(py.state.jobBodies.length, 0);
    assert.equal(py.state.hits.providers, 0); // a hit never even checks for keys
    const st = await t.get(`/api/v1/notes/${VID(1)}`);
    assert.equal(st.json.state, "ready");
    const again = await bytes(t, "GET", `/api/v1/notes/${VID(1)}/file`, undefined, { "if-none-match": `"${key}"` });
    assert.equal(again.res.status, 304);
  } finally {
    await done();
  }
});

test("miss: GET file is 404 not_cached; HF down is 503 cache_unavailable", async () => {
  const { py, t, done } = await setup();
  try {
    let r = await t.get(`/api/v1/notes/${VID(1)}/file`);
    assert.equal(r.status, 404);
    assert.equal(r.json.code, "not_cached");
    py.state.finish(VID(1));
    py.state.cacheDown = true;
    r = await t.get(`/api/v1/notes/${VID(1)}/file`);
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "cache_unavailable");
  } finally {
    await done();
  }
});

test("miss: one job per cache key, shared by every caller; key and language go to the worker body only", async () => {
  const { py, t, done } = await setup();
  try {
    const r = await t.post(
      `/api/v1/notes/${VID(1)}`,
      { language: "hi", provider: "groq", model: "m-1" },
      {
        "x-aq-ai-key": FAKE_KEY
      }
    );
    assert.equal(r.status, 202);
    assert.equal(r.json.state, "queued");
    assert.equal(r.json.cacheKey, cacheKeyOf(VID(1), "hi"));
    assert.match(r.json.jobId, /^[a-f0-9]{32}$/);
    const body = py.state.jobsCreated[0].body;
    assert.deepEqual(body, {
      url: `https://www.youtube.com/watch?v=${VID(1)}`,
      provider: "groq",
      language: "hi",
      model: "m-1",
      api_key: FAKE_KEY
    });
    const second = await t.post(`/api/v1/notes/${VID(1)}`, { language: "hi" });
    assert.equal(second.status, 202);
    assert.equal(second.json.jobId, r.json.jobId);
    assert.equal(second.json.cached, true);
    assert.equal(py.state.jobsCreated.length, 1);

    const status = await t.get(`/api/v1/notes/${VID(1)}?lang=hi`);
    assert.equal(status.json.state, "running");
    assert.equal(status.json.pct, 40);
    assert.ok(!JSON.stringify(status.json).includes(FAKE_KEY));

    py.state.finish(VID(1), "hi");
    assert.equal((await t.get(`/api/v1/notes/${VID(1)}?lang=hi`)).json.state, "ready");
  } finally {
    await done();
  }
});

test("miss without a key: server key is used, otherwise 409 ai_key_required and nothing starts", async () => {
  const { py, t, done } = await setup();
  try {
    py.state.serverKeys.gemini = false;
    const r = await t.post(`/api/v1/notes/${VID(1)}`, { provider: "gemini" });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "ai_key_required");
    assert.deepEqual([r.json.provider, r.json.task], ["gemini", "notes"]);
    assert.equal(py.state.jobBodies.length, 0);
    const ok = await t.post(`/api/v1/notes/${VID(1)}`, { provider: "groq" });
    assert.equal(ok.status, 202);
    assert.equal("api_key" in py.state.jobsCreated[0].body, false);
  } finally {
    await done();
  }
});

test("keys are only accepted over HTTPS through a proxy, and must look like keys", async () => {
  const { t, done } = await setup();
  try {
    let r = await t.post(`/api/v1/notes/${VID(1)}`, {}, { "x-aq-ai-key": FAKE_KEY, "x-forwarded-proto": "http" });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, "insecure_transport");
    r = await t.post(`/api/v1/notes/${VID(1)}`, {}, { "x-aq-ai-key": FAKE_KEY, "x-forwarded-proto": "https" });
    assert.equal(r.status, 202);
    r = await t.post(`/api/v1/notes/${VID(2)}`, {}, { "x-aq-ai-key": "short" });
    assert.equal(r.status, 400);
  } finally {
    await done();
  }
});

test("worker errors: busy 429 with Retry-After, refusal 422 with the key scrubbed, down 503 py_offline", async () => {
  const { py, t, done } = await setup();
  try {
    py.state.busy = true;
    let r = await t.post(`/api/v1/notes/${VID(1)}`, {});
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("retry-after"), "6");
    py.state.busy = false;
    py.state.rejectWith = `provider said no to ${FAKE_KEY}`;
    r = await t.post(`/api/v1/notes/${VID(1)}`, {}, { "x-aq-ai-key": FAKE_KEY });
    assert.equal(r.status, 422);
    assert.ok(!r.text.includes(FAKE_KEY));
    assert.match(r.json.error, /\[key\]/);
  } finally {
    await done();
  }
  const t2 = await startApp(); // no worker at all
  try {
    const r = await t2.get(`/api/v1/notes/${VID(1)}`);
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "py_offline");
  } finally {
    await t2.close();
  }
});

test("html / pdf render from the cache; draft streams while a job runs; render/pdf takes a gzip body", async () => {
  const { py, t, done } = await setup();
  try {
    assert.equal((await t.get(`/api/v1/notes/${VID(1)}/html`)).json.code, "not_cached");
    await t.post(`/api/v1/notes/${VID(1)}`, {});
    assert.equal((await t.get(`/api/v1/notes/${VID(1)}/draft`)).status, 404);
    py.state.jobs.values().next().value.pages = 2;
    const d = await t.get(`/api/v1/notes/${VID(1)}/draft`);
    assert.equal(d.status, 200);
    assert.match(d.text, /draft 2/);
    assert.equal((await t.get(`/api/v1/notes/${VID(1)}`)).json.pages, 2);

    py.state.finish(VID(1));
    const h = await t.get(`/api/v1/notes/${VID(1)}/html`);
    assert.equal(h.status, 200);
    assert.equal(h.headers.get("content-security-policy"), "default-src 'none'");
    const p = await t.get(`/api/v1/notes/${VID(1)}/pdf`);
    assert.equal(p.headers.get("content-type"), "application/pdf");

    const env = envelope(VID(3));
    const res = await fetch(t.base + "/api/v1/notes/render/pdf", {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: env
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "%PDF-1.4 rendered");
    assert.deepEqual(py.state.renderBodies[0].body, env);
    assert.equal(py.state.renderBodies[0].type, "application/gzip");
    const notGzip = await fetch(t.base + "/api/v1/notes/render/pdf", {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: "plain"
    });
    assert.equal(notGzip.status, 400);
    const tooBig = await fetch(t.base + "/api/v1/notes/render/pdf", {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: Buffer.alloc(5 * 1024 * 1024 + 10, 0x1f)
    });
    assert.equal(tooBig.status, 413);
  } finally {
    await done();
  }
});
