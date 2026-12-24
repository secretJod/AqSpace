/* launch-limits.test.js - the sign-up cap (MAX_USERS, waitlist) and the per-user token buckets on the server's
   own AI key. Read next: src/services/server-quota-service.js, src/middleware/google-auth.js */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config/load-config.js";
import { startApp, startMockPython, envelope, cacheKeyOf, VID, FAKE_KEY } from "./helpers.js";

const G = {
  clientId: "cid.apps.googleusercontent.com",
  clientSecret: "shh",
  redirectUri: "http://localhost:5180/api/v1/auth/google/callback",
  sessionSecret: "x".repeat(40),
  sessionMaxAgeMs: 3_600_000,
  afterLogin: "/",
  authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://google.test/token",
  tokeninfoUrl: "https://google.test/tokeninfo"
};
const DAY = 24 * 3_600_000;

/** A fake Google whose signed-in subject can be switched between logins. */
function fakeGoogle() {
  const st = { sub: "g-1" };
  st.fetch = async (url) => {
    const json = (o) =>
      new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (String(url) === G.tokenUrl) return json({ id_token: "idtok" });
    return json({
      aud: G.clientId,
      iss: "https://accounts.google.com",
      sub: st.sub,
      email: `${st.sub}@x.y`,
      email_verified: true,
      name: st.sub,
      exp: String(Math.floor(Date.now() / 1000) + 3600)
    });
  };
  return st;
}

const cookieOf = (res, name) =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith(name + "="))
    ?.split(";")[0];

async function login(t) {
  const r1 = await fetch(t.base + "/api/v1/auth/google/login", { redirect: "manual" });
  const state = new URL(r1.headers.get("location")).searchParams.get("state");
  const r2 = await fetch(t.base + `/api/v1/auth/google/callback?code=c&state=${state}`, {
    headers: { cookie: cookieOf(r1, "aq_oauth_state") },
    redirect: "manual"
  });
  return { r1, r2, session: cookieOf(r2, "aq_session"), waitlist: cookieOf(r2, "aq_waitlist") };
}

// ---------------------------------------------------------------------------
// Sign-up cap
// ---------------------------------------------------------------------------

test("cap reached: a new account is refused with the waitlist, an existing user still signs in", async () => {
  const g = fakeGoogle();
  const t = await startApp({ overrides: { authMode: "google", google: { ...G, maxUsers: 2 } }, googleFetch: g.fetch });
  try {
    const first = await login(t);
    assert.equal(new URL(first.r1.headers.get("location")).searchParams.get("prompt"), "select_account");
    assert.ok(first.session);
    g.sub = "g-2";
    assert.ok((await login(t)).session);
    assert.equal((await t.get("/api/v1/auth/status")).json.signupOpen, false);

    g.sub = "g-3";
    const refused = await login(t);
    assert.equal(refused.r2.status, 302);
    assert.equal(refused.r2.headers.get("location"), "/?waitlist=1");
    assert.equal(refused.session, undefined);
    assert.ok(refused.waitlist);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM users WHERE external_id = 'g-3'").get().n, 0);
    const s = (await t.get("/api/v1/auth/status", { cookie: refused.waitlist })).json;
    assert.equal(s.signedIn, false);
    assert.equal(s.waitlist, true);
    assert.equal((await t.get("/api/v1/auth/status")).json.waitlist, false); // another browser
    assert.equal((await t.get("/api/v1/auth/status", { cookie: "aq_waitlist=forged" })).json.waitlist, false);

    g.sub = "g-1";
    const back = await login(t);
    assert.ok(back.session);
    assert.equal(back.r2.headers.get("location"), "/");
    assert.equal((await t.get("/api/v1/me", { cookie: back.session })).json.user.name, "g-1");
  } finally {
    await t.close();
  }
});

test("MAX_USERS: default 100, 0 = no cap", async () => {
  assert.equal(loadConfig({}).google.maxUsers, 100);
  assert.equal(loadConfig({ MAX_USERS: "0" }).google.maxUsers, 0);
  const g = fakeGoogle();
  const t = await startApp({ overrides: { authMode: "google", google: { ...G, maxUsers: 0 } }, googleFetch: g.fetch });
  try {
    for (const sub of ["a", "b", "c"]) {
      g.sub = sub;
      assert.ok((await login(t)).session);
    }
    assert.equal((await t.get("/api/v1/auth/status")).json.signupOpen, true);
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// Server-key token buckets
// ---------------------------------------------------------------------------

async function setup(serverQuota) {
  const py = await startMockPython();
  const now = { t: Date.parse("2026-12-24T00:00:00Z") };
  const t = await startApp({ py, overrides: { serverQuota }, clock: () => now.t });
  return { py, t, now, done: async () => (await t.close(), await py.close()) };
}

const startNotes = (t, n, headers) => t.post(`/api/v1/notes/${VID(n)}`, { language: "en" }, headers);

test("notes: only a newly started job spends a token; cache hits and running jobs are free", async () => {
  const { py, t, done } = await setup({ notes: 2, smart: 0, assistant: 0 });
  try {
    py.state.cache.set(cacheKeyOf(VID(9)), envelope(VID(9)));
    for (let i = 0; i < 3; i++) assert.equal((await startNotes(t, 9)).status, 200); // cached: free
    assert.equal((await startNotes(t, 1)).status, 202); // new job: 1 token
    assert.equal((await startNotes(t, 1)).status, 202); // same job still running: free
    assert.equal((await t.get("/api/v1/ai/quota")).json.tasks.notes.remaining, 1);
    py.state.rejectWith = "no";
    assert.equal((await startNotes(t, 2)).status, 422); // refused by the worker: refunded
    py.state.rejectWith = null;
    assert.equal((await startNotes(t, 3)).status, 202);
    assert.equal(py.state.jobsCreated.length, 2);
    assert.equal((await t.get("/api/v1/ai/quota")).json.tasks.notes.remaining, 0);
  } finally {
    await done();
  }
});

test("empty bucket: 429 server_quota_exhausted with task, retryAfterSec and Retry-After; no worker job", async () => {
  const { py, t, done } = await setup({ notes: 2, smart: 0, assistant: 0 });
  try {
    await startNotes(t, 1);
    await startNotes(t, 2);
    const r = await startNotes(t, 3);
    assert.equal(r.status, 429);
    assert.deepEqual(Object.keys(r.json).sort(), ["code", "error", "retryAfterSec", "task"]);
    assert.equal(r.json.code, "server_quota_exhausted");
    assert.equal(r.json.task, "notes");
    assert.equal(r.json.retryAfterSec, 12 * 3600); // 2 per day: one token every 12 h
    assert.equal(r.headers.get("retry-after"), String(12 * 3600));
    assert.equal(py.state.jobsCreated.length, 2);
    // cached notes still work with an empty bucket
    py.state.cache.set(cacheKeyOf(VID(9)), envelope(VID(9)));
    assert.equal((await startNotes(t, 9)).status, 200);
  } finally {
    await done();
  }
});

test("own key: never charged, even with an empty bucket", async () => {
  const { py, t, done } = await setup({ notes: 1, smart: 1, assistant: 1 });
  try {
    for (let i = 1; i <= 3; i++) assert.equal((await startNotes(t, i, { "x-aq-ai-key": FAKE_KEY })).status, 202);
    const q = (await t.get("/api/v1/ai/quota")).json.tasks;
    assert.equal(q.notes.remaining, 1);
    assert.equal(q.smart.remaining, 1);
    assert.equal(py.state.jobsCreated.length, 3);
  } finally {
    await done();
  }
});

test("refill: tokens come back continuously over 24 h and survive in SQLite", async () => {
  const { t, now, done } = await setup({ notes: 4, smart: 0, assistant: 0 });
  try {
    for (let i = 1; i <= 4; i++) assert.equal((await startNotes(t, i)).status, 202);
    let q = (await t.get("/api/v1/ai/quota")).json.tasks.notes;
    assert.deepEqual([q.remaining, q.capacity, q.nextTokenInSec], [0, 4, 6 * 3600]);
    assert.equal((await startNotes(t, 5)).json.retryAfterSec, 6 * 3600);

    now.t += 3 * 3600_000; // half a token
    q = (await t.get("/api/v1/ai/quota")).json.tasks.notes;
    assert.deepEqual([q.remaining, q.nextTokenInSec], [0, 3 * 3600]);
    now.t += 3 * 3600_000; // one token
    assert.equal((await startNotes(t, 5)).status, 202);
    assert.equal((await startNotes(t, 6)).status, 429);

    now.t += 2 * DAY; // never above capacity
    q = (await t.get("/api/v1/ai/quota")).json.tasks.notes;
    assert.deepEqual([q.remaining, q.nextTokenInSec, q.fullInSec], [4, 0, 0]);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM server_quota").get().n, 1);
  } finally {
    await done();
  }
});

test("smart and assistant buckets: charged per started run / answered question, refunded on failure", async () => {
  const { py, t, done } = await setup({ notes: 0, smart: 1, assistant: 1 });
  try {
    const playlist = { title: "A", videos: [1, 2, 3].map((i) => ({ videoId: VID(i), title: `L${i}` })) };
    assert.equal((await t.post("/api/v1/smart", { playlist })).status, 202);
    const s = await t.post("/api/v1/smart", { playlist });
    assert.equal(s.status, 429);
    assert.equal(s.json.task, "smart");

    const context = [{ videoId: VID(1), title: "L1", notes: { sections: [] } }];
    py.state.askAnswer = () => [500, {}];
    assert.equal((await t.post("/api/v1/ai/ask", { question: "q?", context })).status, 502); // refunded
    py.state.askAnswer = () => [200, { answer: "a", found: true, citations: [] }];
    assert.equal((await t.post("/api/v1/ai/ask", { question: "q?", context })).status, 200);
    const a = await t.post("/api/v1/ai/ask", { question: "q?", context });
    assert.equal(a.status, 429);
    assert.equal(a.json.task, "assistant");
  } finally {
    await done();
  }
});

test("0 = unlimited; defaults apply to Google sign-in only", async () => {
  const { py, t, done } = await setup({ notes: 0, smart: 0, assistant: 0 });
  try {
    for (let i = 1; i <= 8; i++) assert.equal((await startNotes(t, i)).status, 202);
    assert.equal(py.state.jobsCreated.length, 8);
    const q = (await t.get("/api/v1/ai/quota")).json;
    assert.deepEqual(q.tasks.notes, { capacity: 0, unlimited: true, remaining: null, nextTokenInSec: 0, fullInSec: 0 });
  } finally {
    await done();
  }
  assert.deepEqual(loadConfig({ AUTH_MODE: "google" }).serverQuota, { notes: 5, smart: 3, assistant: 30 });
  assert.deepEqual(loadConfig({}).serverQuota, { notes: 0, smart: 0, assistant: 0 });
  assert.deepEqual(
    loadConfig({
      AUTH_MODE: "google",
      SERVER_KEY_NOTES_PER_DAY: "0",
      SERVER_KEY_SMART_PER_DAY: "7",
      SERVER_KEY_ASK_PER_DAY: "9"
    }).serverQuota,
    { notes: 0, smart: 7, assistant: 9 }
  );
});
