/* helpers.js - shared test tools: startApp() runs the real app on a random port with an in-memory database,
   startMockPython() is a small stand-in for the Python worker (notes cache, jobs, smart, ask, key tests).
   VID(n) and JOB(n) make valid ids; cacheKeyOf() follows the worker's hash recipe. */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { loadConfig } from "../src/config/load-config.js";
import { createApp } from "../src/app.js";

export const VID = (n) => String(n).padStart(11, "a"); // valid 11-char ids: aaaaaaaaaa1 ...
export const JOB = (n) => String(n).padStart(32, "0"); // valid 32-hex job ids
// A fixed test-only master secret for encrypted AI keys (never the real data/.key-secret).
export const TEST_KEY_SECRET = Buffer.alloc(32, 7).toString("base64");
export const ALL_SERVER_KEYS = () => ({ gemini: true, groq: true, nvidia: true, xai: true, huggingface: true });
/** A fake key that looks real; tests assert it never shows up anywhere it should not. */
export const FAKE_KEY = "gsk_FAKEKEY1234567890abcdefXYZ";

/** The worker's cache key recipe (ADR contract): sha256 of four lines, lowercase hex. */
export const cacheKeyOf = (videoId, language = "en", format = "1") =>
  createHash("sha256").update(["aqspace-notes", videoId, format, language].join("\n"), "utf8").digest("hex");

/** A gzip notes envelope like the worker stores it. */
export function envelope(videoId, language = "en") {
  const key = cacheKeyOf(videoId, language);
  return gzipSync(
    Buffer.from(
      JSON.stringify({
        schema: "aqspace.notes-cache",
        format_version: "1",
        cache_key: key,
        video_id: videoId,
        language,
        created_at: "2026-11-29T10:00:00Z",
        notes: { meta: { title: "t" }, cover: {}, sections: [], glossary: [], recap: {} }
      })
    )
  );
}

function listen(server) {
  return new Promise((res) => server.listen(0, "127.0.0.1", () => res(server.address().port)));
}

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });

/** A tiny stand-in for the Python worker. `py.state` can be changed by tests. */
export async function startMockPython() {
  const state = {
    cache: new Map(), // cacheKey -> gzip Buffer
    cacheDown: false, // HF unreachable: cache reads answer 503
    jobsCreated: [], // {id, body} of every POST /api/jobs that started a job
    jobBodies: [], // every POST /api/jobs body
    nextJob: 1,
    jobs: new Map(), // jobId -> {status, pct, cacheKey, ...}
    byKey: new Map(), // cacheKey -> jobId of the latest job
    oldNotes: new Map(), // jobId -> notes JSON in an old job folder (migration)
    oldNotesDown: false,
    busy: false,
    rejectWith: null,
    playlistUrls: [],
    renderBodies: [],
    hits: { cache: 0, providers: 0 },
    providers: [],
    providersStatus: 200,
    serverKeys: ALL_SERVER_KEYS(),
    keyTests: [],
    askBodies: [],
    smartBodies: [],
    smartJobs: new Map(), // jobId -> {status, pct, result?, error?}
    askAnswer: (body) => [
      200,
      {
        answer: "From your notes: " + body.notes.length,
        found: true,
        citations: body.notes
          .slice(0, 1)
          .map((n) => ({ video_id: n.video_id, title: n.title, heading: "Intro", start_sec: 75.4 })),
        used_notes: body.notes.length,
        provider: body.provider
      }
    ],
    keyTestAnswer: (body) =>
      body.api_key.includes("BAD")
        ? { ok: false, kind: "invalid", error: `Key ${body.api_key} was rejected by the provider.` }
        : { ok: true }
  };

  /** Test helper: the job for these notes finished and its file is in the cache. */
  state.finish = (videoId, language = "en") => {
    const key = cacheKeyOf(videoId, language);
    state.cache.set(key, envelope(videoId, language));
    const id = state.byKey.get(key);
    if (id) state.jobs.get(id).status = "done";
    return key;
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const json = (code, o) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(o));
    };
    const jobJson = (id) => {
      const j = state.jobs.get(id);
      return {
        job_id: id,
        status: j.status,
        pct: j.pct,
        stage: j.stage ?? "x",
        message: j.message ?? "m",
        ...(j.error ? { error: j.error } : {}),
        ...(j.chunk != null ? { chunk: j.chunk, chunks: j.chunks } : {}),
        ...(j.pages != null ? { pages: j.pages } : {})
      };
    };
    let m;
    if (u.pathname === "/api/cache/key") {
      const vid = u.searchParams.get("video_id");
      const lang = u.searchParams.get("language");
      if (!/^[A-Za-z0-9_-]{11}$/.test(vid || "")) return json(400, { error: "bad id", code: "invalid_video_id" });
      const key = cacheKeyOf(vid, lang);
      return json(200, { cache_key: key, format_version: "1", language: lang, cached: state.cache.has(key) });
    }
    if ((m = /^\/api\/cache\/([a-f0-9]{64})(?:\/notes\.(html|pdf))?$/.exec(u.pathname))) {
      state.hits.cache++;
      if (state.cacheDown) return json(503, { error: "down", code: "cache_unavailable" });
      const file = state.cache.get(m[1]);
      if (!file) return json(404, { error: "miss", code: "not_cached" });
      if (m[2] === "html") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'"
        });
        return res.end("<h1>notes</h1>");
      }
      if (m[2] === "pdf") {
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="n.pdf"'
        });
        return res.end("%PDF-1.4 fake");
      }
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": String(file.length),
        "cache-control": "no-store",
        etag: `"${m[1]}"`,
        "x-aq-notes-key": m[1],
        "x-aq-notes-format": "1"
      });
      return res.end(file);
    }
    if (req.method === "POST" && u.pathname === "/api/jobs") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      state.jobBodies.push(body);
      if (state.busy) return json(429, { error: "busy" });
      if (state.rejectWith) return json(400, { error: state.rejectWith });
      const vid = new URL(body.url).searchParams.get("v");
      const key = cacheKeyOf(vid, body.language || "en");
      if (state.cache.has(key)) return json(200, { cached: true, cache_key: key });
      const running = state.byKey.get(key);
      if (running && ["queued", "running"].includes(state.jobs.get(running).status))
        return json(202, { job_id: running, cache_key: key });
      const id = JOB(state.nextJob++);
      state.jobsCreated.push({ id, body });
      state.jobs.set(id, { status: "running", pct: 40, cacheKey: key });
      state.byKey.set(key, id);
      return json(202, { job_id: id, cache_key: key });
    }
    if (req.method === "GET" && u.pathname === "/api/jobs") {
      const id = state.byKey.get(u.searchParams.get("cache_key"));
      if (!id || !state.jobs.has(id)) return json(404, { error: "no job" });
      return json(200, jobJson(id));
    }
    if ((m = /^\/api\/jobs\/([a-f0-9]{32})\/draft\.html$/.exec(u.pathname))) {
      const j = state.jobs.get(m[1]);
      if (!j || !j.pages) return json(404, { error: "No pages yet." });
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'"
      });
      return res.end(`<h1>draft ${j.pages}</h1>`);
    }
    if ((m = /^\/api\/jobs\/([a-f0-9]{32})\/notes\.json$/.exec(u.pathname))) {
      if (state.oldNotesDown) return json(500, { error: "broken" });
      const notes = state.oldNotes.get(m[1]);
      if (!notes) return json(404, { error: "gone" });
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(req.method === "HEAD" ? undefined : JSON.stringify(notes));
    }
    if (req.method === "POST" && u.pathname === "/api/render/pdf") {
      const body = await readBody(req);
      state.renderBodies.push({ type: req.headers["content-type"], body });
      if (body[0] !== 0x1f) return json(400, { error: "not gzip", code: "invalid_envelope" });
      res.writeHead(200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename="n.pdf"' });
      return res.end("%PDF-1.4 rendered");
    }
    if (req.method === "POST" && u.pathname === "/api/smart") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      state.smartBodies.push(body);
      if (state.busy) return json(429, { error: "busy" });
      const id = JOB(1000 + state.nextJob++);
      state.smartJobs.set(id, { status: "running", pct: 10, provider: body.provider, model: body.model || "" });
      return json(202, { job_id: id });
    }
    if ((m = /^\/api\/smart\/([a-f0-9]{32})$/.exec(u.pathname))) {
      const j = state.smartJobs.get(m[1]);
      if (!j) return json(404, { error: "Job not found" });
      return json(200, { job_id: m[1], stage: "", message: "m", ...j });
    }
    if (u.pathname === "/api/playlist") {
      state.playlistUrls.push(u.searchParams.get("url"));
      return json(200, {
        id: "PLabcdefghij",
        title: "T",
        channel: "C",
        count: 1,
        videos: [{ id: VID(1), title: "v", channel: "C", duration_sec: 61 }],
        truncated: false,
        skipped: 0
      });
    }
    if (u.pathname === "/api/providers") {
      state.hits.providers++;
      const withKeys = Object.entries(state.serverKeys).map(([id, k]) => ({ id, label: id, server_key: k }));
      return json(state.providersStatus, { providers: [...state.providers, ...withKeys] });
    }
    if (req.method === "POST" && u.pathname === "/api/keys/test") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      state.keyTests.push(body);
      return json(200, state.keyTestAnswer(body));
    }
    if (req.method === "POST" && u.pathname === "/api/ask") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      state.askBodies.push(body);
      return json(...state.askAnswer(body));
    }
    if (/^\/static\/fonts\/([A-Za-z0-9._-]+)$/.test(u.pathname)) {
      res.writeHead(200, { "content-type": "font/woff2" });
      return res.end("font");
    }
    json(404, { error: "nope" });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      })
  };
}

/** Starts the real app on a random port with an in-memory database. */
export async function startApp({
  py,
  overrides = {},
  authenticate,
  clock,
  fetchImpl,
  googleFetch,
  withUi = false
} = {}) {
  let uiDir = "";
  if (withUi) {
    uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "aq-ui-"));
    fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>ui</title>");
    fs.writeFileSync(path.join(uiDir, "app.js"), "//js");
    fs.writeFileSync(path.join(uiDir, "serve.ps1"), "secret");
    fs.writeFileSync(path.join(uiDir, "README.md"), "docs");
    for (const f of [
      "package.json",
      "package-lock.json",
      "eslint.config.mjs",
      "eslint.config.js",
      ".npmrc",
      "notes.txt"
    ])
      fs.writeFileSync(path.join(uiDir, f), "{}");
    for (const d of ["css", "js", "vendor", "screenshots"]) fs.mkdirSync(path.join(uiDir, d));
    fs.writeFileSync(path.join(uiDir, "css", "styles.css"), "body{}");
    fs.writeFileSync(path.join(uiDir, "js", "app.js"), "//js");
    fs.writeFileSync(path.join(uiDir, "vendor", "chart.umd.min.js"), "//chart");
    fs.writeFileSync(path.join(uiDir, "screenshots", "desktop.png"), "png");
    fs.mkdirSync(path.join(uiDir, "_landing-backup"));
    fs.writeFileSync(path.join(uiDir, "_landing-backup", "index.html"), "old");
  }
  const config = loadConfig(
    {},
    {
      dbFile: ":memory:",
      log: false,
      uiDir,
      devLogDir: "",
      runDir: "",
      pyUrl: py ? py.url : "http://127.0.0.1:9",
      keySecret: TEST_KEY_SECRET,
      keySecretFile: "",
      notes: { pollMinMs: 0, verifyMs: 0, pyTimeoutMs: 2000, importTimeoutMs: 2000 },
      rate: { general: { max: 100000, windowMs: 60000 }, heavy: { max: 100000, windowMs: 60000 } },
      ...overrides
    }
  );
  const app = createApp(config, { authenticate, clock, fetchImpl, googleFetch });
  const server = http.createServer(app);
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  async function call(method, p, body, headers = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined
    });
    const txt = await res.text();
    let json = null;
    try {
      json = JSON.parse(txt);
    } catch {
      /* not json */
    }
    return { status: res.status, json, text: txt, headers: res.headers };
  }
  return {
    base,
    app,
    db: app.locals.db,
    repo: app.locals.repo,
    config,
    call,
    get: (p, h) => call("GET", p, undefined, h),
    post: (p, b, h) => call("POST", p, b, h),
    put: (p, b, h) => call("PUT", p, b, h),
    patch: (p, b, h) => call("PATCH", p, b, h),
    del: (p, h) => call("DELETE", p, undefined, h),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => {
          try {
            app.locals.db.close();
          } catch {
            /* closed */
          }
          if (uiDir) fs.rmSync(uiDir, { recursive: true, force: true });
          r();
        });
      })
  };
}
