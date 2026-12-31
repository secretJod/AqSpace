/* =====================================================================================================
   notes-jobs.js - "Get notes": fetch shared notes or have them written, and keep them (AQ.notesJobs)

   What this file does:
     Gets the notes of a video and keeps them in this browser (IndexedDB store `notes`, core/db.js). It is
     the single source of truth for notes state: the notes button, the notes panel and the video rows all
     read `status(videoId)` and listen with `subscribe(fn)`.

   How notes are found:
     1. Notes already in this browser are "ready" straight away, with or without a server.
     2. Otherwise POST /api/v1/notes/<id> {language, provider} with the user's key in the X-AQ-* headers.
        The server first looks in the shared notes cache: a hit comes back at once as the gzip notes file
        (no AI call, no key needed). A miss starts one job on the worker (202) and this file polls
        GET /api/v1/notes/<id>?lang=; when it says "ready" the file is fetched from /file.
     3. The file is unpacked (AQ.api.readNotes), its cache key checked, and the notes are saved with
        origin "cache". Notes moved from the old server copy have origin "migrated" and no cache key.
     A worker restart forgets running jobs; the next poll then says "none" and this file posts once more
     (the worker resumes from its checkpoints). The server has no key to do that on its own.

   AI keys:
     start() and retry() go through AQ.aiKeys.requireKey("notes", ...); a 409 {code:"ai_key_required"}
     sends the user to Settings and the job starts again once a key is saved.

   Storage:
     The notes live in IndexedDB. Only the videos whose job is queued or running are remembered in
     localStorage (`aq.notes.v1`), so they resume polling after a reload. At most MAX_RUNNING jobs run
     at once; extra videos wait here until a slot frees.

   Read next:
     `start()` in section 3, then `postJob()` and `pollServer()`. note-button.js draws the state and
     notes-view.js shows the notes (from the server page when shared, from IndexedDB otherwise).
   ===================================================================================================== */
(function () {
  "use strict";
  var u = AQ.util;

  var KEY = "aq.notes.v1";
  var LANG = "en"; // the language notes are written in (the only one offered so far)
  var JOB_RE = /^[a-f0-9]{32}$/;
  var HASH_RE = /^[a-f0-9]{64}$/;
  var MAX_RUNNING = 2;
  var POLL_MS = 1500;
  var BUSY_RETRY_MS = 6000;
  var STALE_MS = 40 * 60 * 1000;
  var OFFLINE_MSG = "AQspace server is not running. Start it with: docker compose up";
  var FULL_MSG =
    "This browser's storage is full, so the notes could not be saved here. They can still be opened from the server.";

  // videoId -> {state, pct, stage, message, jobId, cacheKey, origin, local, error, pages, startedAt, polling, fails, reposts, video}
  var entries = {};
  var waiting = []; // video ids waiting for a free slot (no server job yet)
  var listeners = [];
  var posting = 0; // POSTs in flight
  var tickTimer = null;

  function serverMode() {
    return !!(AQ.api && AQ.api.available && AQ.api.available());
  }
  function npath(id, tail) {
    return "/api/v1/notes/" + id + (tail || "") + "?lang=" + LANG;
  }
  function nurl(id, tail) {
    return AQ.api.base + npath(id, tail);
  }

  // ===== 1. persistence of in-flight jobs (the notes themselves are in IndexedDB) =====
  function save() {
    try {
      var out = {};
      Object.keys(entries).forEach(function (id) {
        var e = entries[id];
        if (e.state === "queued" || e.state === "running") out[id] = { state: e.state };
      });
      AQ.storage.set(KEY, JSON.stringify(out));
    } catch {
      /* storage blocked: keep working in memory */
    }
  }
  function make(state) {
    return {
      state: state,
      pct: state === "ready" ? 100 : 0,
      stage: "",
      message: "",
      jobId: null,
      cacheKey: null,
      origin: "",
      local: false,
      error: "",
      pages: 0,
      startedAt: Date.now(),
      polling: false,
      fails: 0,
      reposts: 0,
      video: null
    };
  }
  function loadInFlight() {
    var o = {};
    try {
      o = JSON.parse(AQ.storage.get(KEY) || "{}") || {};
    } catch {
      o = {};
    }
    Object.keys(o).forEach(function (id) {
      var r = o[id];
      if (!u.ID_RE.test(id) || !r || (r.state !== "queued" && r.state !== "running")) return;
      entries[id] = make("queued");
      entries[id].message = "Resuming…";
      entries[id].video = { id: id };
      entries[id].resume = true;
      waiting.push(id);
    });
  }
  /* What this browser already holds: every saved video is ready; the cacheKey index says which are shared. */
  function loadLocal() {
    return Promise.all([AQ.db.keys("notes"), AQ.db.indexKeys("notes", "cacheKey")]).then(function (rs) {
      var shared = {};
      rs[1].forEach(function (k) {
        if (Array.isArray(k.primaryKey)) shared[k.primaryKey.join("|")] = k.key;
      });
      rs[0].forEach(function (pk) {
        if (!Array.isArray(pk) || pk[1] !== LANG || !u.ID_RE.test(pk[0])) return;
        var id = pk[0];
        var cur = entries[id];
        if (cur && (cur.state === "queued" || cur.state === "running") && !cur.resume) return;
        removeWaiting(id);
        var e = make("ready");
        e.local = true;
        e.cacheKey = shared[pk.join("|")] || null;
        e.message = "Notes ready";
        entries[id] = e;
        changed(id);
      });
    });
  }

  // ===== 2. public reads =====
  function snapshot(id) {
    var e = entries[id];
    if (!e) return { state: "none", pct: 0, stage: "", message: "", jobId: null, error: "", pages: 0 };
    return {
      state: e.state,
      pct: Math.max(0, Math.min(100, Math.round(e.pct || 0))),
      stage: e.stage || "",
      message: e.message || "",
      jobId: e.jobId,
      error: e.error || "",
      pages: e.state === "running" ? e.pages || 0 : 0
    };
  }
  /**
   * Current notes state of a video.
   * @param {string} id YouTube video id.
   * @returns {{state: string, pct: number, stage: string, message: string, jobId: (string|null), error: string,
   *   pages: number}} state is one of "none", "queued", "running", "ready", "error"; pct is 0-100; pages counts
   *   the notebook pages already readable in the live preview (only while running).
   */
  function status(id) {
    return snapshot(id);
  }
  /**
   * Links to the finished notes of a video.
   * @param {string} id YouTube video id.
   * @returns {{html?: string, pdf?: string, local: boolean}|null} Server URLs when the notes are in the shared
   *   cache and the API is reachable; `local` is true when the notes are (also) kept in this browser, so
   *   notes-view.js can draw them from IndexedDB and pdf(id) can render them. null unless ready.
   */
  function urls(id) {
    var e = entries[id];
    if (!e || e.state !== "ready") return null;
    var out = { local: !!e.local };
    if (e.cacheKey && serverMode()) {
      out.html = nurl(id, "/html");
      out.pdf = nurl(id, "/pdf");
    }
    return out;
  }
  /**
   * Live preview of a running job: the pages finished so far.
   * @param {string} id YouTube video id.
   * @returns {string|null} The API URL, or null unless the job is running and at least one page is ready.
   */
  function draftUrl(id) {
    var e = entries[id];
    if (!e || e.state !== "running" || !e.pages || !serverMode()) return null;
    return nurl(id, "/draft");
  }
  /* Notes restored from Google Drive arrive as a reference (cacheKey, no body). Fetch the body from the
     shared cache the first time they are read and keep it; savedAt stays as it was, so the sync sees no
     change. Without a server the stub comes back as it is (notes: null). */
  function fillStub(rec) {
    if (!serverMode()) return rec;
    return AQ.api
      .fetchRaw("GET", npath(rec.videoId, "/file"), undefined, { timeout: 60000 })
      .then(function (res) {
        if (res.status !== 200) return rec;
        return AQ.api.readNotes(res, rec.cacheKey).then(function (env) {
          var full = Object.assign({}, rec, {
            notes: env.notes,
            formatVersion: env.format_version != null ? String(env.format_version) : rec.formatVersion
          });
          delete full.title;
          return AQ.db.put("notes", full).then(
            function () {
              return full;
            },
            function () {
              return full; // a full disk: show the notes anyway
            }
          );
        });
      })
      .catch(function () {
        return rec;
      });
  }
  /**
   * The saved notes of a video.
   * @param {string} id YouTube video id.
   * @returns {Promise<object|null>} The notes record ({videoId, language, cacheKey, notes, origin, savedAt}) or null.
   */
  function local(id) {
    return AQ.db.get("notes", [id, LANG]).then(
      function (r) {
        if (r && !r.notes && r.cacheKey) return fillStub(r);
        return r || null;
      },
      function () {
        return null;
      }
    );
  }
  /**
   * A PDF of the notes: from the shared cache when they are there, else rendered by the server from the
   * copy in this browser (POST /api/v1/notes/render/pdf, nothing is stored).
   * @param {string} id YouTube video id.
   * @returns {Promise<Blob>} Rejects with a readable message.
   */
  function pdf(id) {
    var e = entries[id];
    if (!serverMode()) return Promise.reject(new Error("The AQspace server is needed to make a PDF."));
    var fromCache = function () {
      return AQ.api.fetchRaw("GET", npath(id, "/pdf"), undefined, { timeout: 60000 });
    };
    var fromLocal = function () {
      return local(id).then(function (rec) {
        if (!rec) throw new Error("These notes are not saved in this browser.");
        return AQ.gzip
          .packJson({
            schema: "aqspace.notes-cache",
            format_version: rec.formatVersion || "",
            cache_key: rec.cacheKey || "",
            video_id: rec.videoId,
            language: rec.language,
            created_at: new Date(rec.savedAt || Date.now()).toISOString(),
            notes: rec.notes
          })
          .then(function (body) {
            return AQ.api.fetchRaw("POST", "/api/v1/notes/render/pdf", body, { timeout: 90000 });
          });
      });
    };
    var first = e && e.cacheKey ? fromCache() : fromLocal();
    return first
      .then(function (res) {
        if (res.status === 404 && e && e.cacheKey && e.local) return fromLocal();
        return res;
      })
      .then(function (res) {
        if (res.status !== 200) throw new Error("The PDF could not be made (status " + res.status + ").");
        return res.blob();
      });
  }
  /**
   * Video ids whose notes are kept in this browser.
   * @returns {Array<string>}
   */
  function readyIds() {
    return Object.keys(entries).filter(function (id) {
      return entries[id].state === "ready" && entries[id].local;
    });
  }
  /**
   * Listen for notes state changes of any video.
   * @param {function(string, object): void} fn Called with (videoId, status) after every change.
   * @returns {function(): void} Call it to stop listening.
   */
  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }
  function changed(id) {
    save();
    var s = snapshot(id);
    listeners.slice().forEach(function (fn) {
      try {
        fn(id, s);
      } catch {
        /* a bad listener must not stop the others */
      }
    });
  }

  // ===== 3. starting =====
  function busyOrReady(id) {
    var e = entries[id];
    return !!(e && (e.state === "queued" || e.state === "running" || e.state === "ready"));
  }
  /**
   * Get the notes of a video. Does nothing while they are queued, running or ready.
   * @param {{id: string, title?: string}} video The video; the id must be a valid YouTube id.
   * @returns {void}
   */
  function start(video) {
    var id = video && video.id;
    if (!id || !u.ID_RE.test(id) || busyOrReady(id)) return;
    if (AQ.aiKeys && AQ.aiKeys.requireKey)
      AQ.aiKeys.requireKey("notes", function () {
        startNow(video);
      });
    else startNow(video);
  }
  /**
   * Forget the previous result (usually an error) and start again.
   * @param {string} id YouTube video id.
   * @returns {void}
   */
  function retry(id) {
    if (AQ.aiKeys && AQ.aiKeys.requireKey)
      AQ.aiKeys.requireKey("notes", function () {
        retryNow(id);
      });
    else retryNow(id);
  }
  function startNow(video) {
    var id = video && video.id;
    if (!id || !u.ID_RE.test(id) || busyOrReady(id)) return; // no duplicates
    var e = (entries[id] = make("queued"));
    e.video = video;
    e.message = "Waiting for a free slot…";
    if (waiting.indexOf(id) < 0) waiting.push(id);
    changed(id);
    pump();
  }
  function retryNow(id) {
    var e = entries[id],
      video = (e && e.video) || { id: id };
    removeWaiting(id);
    delete entries[id];
    startNow(video);
  }
  function removeWaiting(id) {
    var i = waiting.indexOf(id);
    if (i >= 0) waiting.splice(i, 1);
  }

  function serverActive() {
    var n = posting;
    Object.keys(entries).forEach(function (id) {
      var e = entries[id];
      if (e.state === "running" || (e.state === "queued" && e.jobId)) n++;
    });
    return n;
  }
  var apiSettled = false; // false until api.js has found (or failed to find) the API and local notes are read
  function pump() {
    if (!apiSettled) return;
    while (waiting.length && serverActive() < MAX_RUNNING) postJob(waiting.shift());
    if (waiting.length) ensureTick();
  }

  function postJob(id) {
    var e = entries[id];
    if (!e || e.state !== "queued") return;
    if (serverMode()) postJobServer(id, e);
    else fail(id, OFFLINE_MSG);
  }

  /* Save an unpacked notes file in IndexedDB and mark the video ready. A full disk still shows the shared copy. */
  function keep(id, e, env) {
    if (e && e.stopTimer) e.stopTimer();
    var key = HASH_RE.test(String(env.cache_key || "")) ? env.cache_key : null;
    var rec = {
      videoId: id,
      language: AQ.migration.normalize.language(env.language || LANG),
      cacheKey: key,
      formatVersion: env.format_version != null ? String(env.format_version) : null,
      notes: env.notes,
      origin: key ? "cache" : "private",
      savedAt: Date.now()
    };
    return AQ.db.put("notes", rec).then(
      function () {
        ready(id, e, key, true, "");
      },
      function (err) {
        ready(id, e, key, false, AQ.db.isQuotaError(err) ? FULL_MSG : "");
      }
    );
  }
  function ready(id, e, key, isLocal, note) {
    if (entries[id] !== e) return;
    e.state = "ready";
    e.pct = 100;
    e.stage = "pdf";
    e.message = note || "Notes ready";
    e.error = "";
    e.cacheKey = key;
    e.local = isLocal;
    e.polling = false;
    if (!isLocal && !key) {
      fail(id, "The notes could not be saved in this browser.");
      return;
    }
    changed(id);
    pump();
  }
  /* GET .../file: the gzip notes file of a finished job or a cache hit. */
  function fetchFile(id, e) {
    e.message = "Downloading the notes…";
    changed(id);
    AQ.api
      .fetchRaw("GET", npath(id, "/file"), undefined, { timeout: 60000 })
      .then(function (res) {
        if (entries[id] !== e) return;
        if (res.status === 200)
          return AQ.api.readNotes(res, e.cacheKey).then(function (env) {
            return keep(id, e, env);
          });
        if (res.status === 503) fail(id, "The notes are ready but the shared notes store is not reachable. Try again.");
        else if (res.status === 404) expire(id, "The notes could not be found. Generate them again.");
        else fail(id, "The notes could not be downloaded (status " + res.status + ").");
      })
      .catch(function () {
        if (entries[id] === e) fail(id, "The notes file could not be read. Try again.");
      });
  }

  /* a status object from GET /api/v1/notes/<id> -> the entry; true when the job is still in progress */
  function applyServerStatus(id, e, d) {
    if (d.cacheKey && HASH_RE.test(String(d.cacheKey))) e.cacheKey = d.cacheKey;
    if (JOB_RE.test(String(d.jobId || ""))) e.jobId = d.jobId;
    if (d.state === "ready") {
      fetchFile(id, e);
      return false;
    }
    if (d.state === "error") {
      fail(id, String(d.error || d.message || "The notes engine reported an error.").slice(0, 300));
      return false;
    }
    if (d.state === "none") {
      // the worker forgot the job (restart): post again, once, with the key
      if (e.reposts < 1) {
        e.reposts++;
        e.state = "queued";
        e.jobId = null;
        e.polling = false;
        if (waiting.indexOf(id) < 0) waiting.unshift(id);
        changed(id);
        pump();
      } else expire(id, String(d.message || "The notes job stopped. Generate again.").slice(0, 160));
      return false;
    }
    var pct = Number(d.progress != null ? d.progress : d.pct);
    e.state = d.state === "running" ? "running" : "queued";
    if (!e.jobId) e.jobId = "server";
    if (isFinite(pct) && pct >= (e.pct || 0)) e.pct = Math.min(100, pct);
    e.stage = String(d.stage || "").slice(0, 20);
    e.message = String(d.message || "").slice(0, 160);
    var pages = Math.round(Number(d.pages));
    if (isFinite(pages) && pages > (e.pages || 0)) e.pages = Math.min(100, pages);
    changed(id);
    return true;
  }
  function readJsonRes(res) {
    return res.json().catch(function () {
      return {};
    });
  }
  function postJobServer(id, e) {
    posting++;
    var held = true;
    function release() {
      if (held) posting--;
      held = false;
    }
    e.message = "Looking for shared notes…";
    changed(id);
    var forTask =
      AQ.aiKeys && AQ.aiKeys.forTask
        ? AQ.aiKeys.forTask("notes", { groq: true })
        : Promise.resolve({ provider: null, headers: {} });
    forTask
      .then(function (t) {
        var body = { language: LANG };
        if (t.provider) body.provider = t.provider;
        // timed until keep() stores the notes, whether they were shared already or written now
        e.stopTimer = AQ.perf ? AQ.perf.start("notes-ready") : null;
        return AQ.api.fetchRaw("POST", "/api/v1/notes/" + id, body, { headers: t.headers, timeout: 60000 });
      })
      .then(function (res) {
        release();
        if (entries[id] !== e) return;
        var type = String(res.headers.get("Content-Type") || "");
        if (res.status === 200 && type.indexOf("gzip") >= 0) {
          e.message = "Shared notes found";
          return AQ.api.readNotes(res).then(function (env) {
            return keep(id, e, env);
          });
        }
        return readJsonRes(res).then(function (data) {
          if (entries[id] !== e) return;
          // the free daily notes are used up: say when the next one is ready, never retry on our own
          if (AQ.quota && AQ.quota.isExhausted(res.status, data)) {
            fail(id, AQ.quota.exhaustedText(data));
            if (AQ.aiKeys && AQ.aiKeys.handleQuota) AQ.aiKeys.handleQuota(data);
            return;
          }
          if (res.status === 429) {
            e.message = "Waiting for a free slot…";
            waiting.push(id);
            changed(id);
            setTimeout(pump, BUSY_RETRY_MS);
            return;
          }
          if (!res.ok) {
            fail(id, String(data.error || "The server answered with status " + res.status + ".").slice(0, 300));
            // 409 ai_key_required: point the user to Settings; once a key is saved the job starts again
            if (res.status === 409 && AQ.aiKeys && AQ.aiKeys.handleError)
              AQ.aiKeys.handleError(data, function () {
                retryNow(id);
              });
            return;
          }
          e.startedAt = Date.now();
          if (applyServerStatus(id, e, data)) ensureTick();
        });
      })
      .catch(function () {
        release();
        if (entries[id] === e) fail(id, OFFLINE_MSG);
      });
  }
  function pollServer(id, e) {
    AQ.api
      .request("GET", npath(id))
      .then(function (r) {
        e.polling = false;
        if (entries[id] !== e) return;
        e.fails = 0;
        if (r.status !== 200 || !r.json) {
          fail(id, String((r.json && r.json.error) || "The server reported a problem.").slice(0, 300));
          return;
        }
        applyServerStatus(id, e, r.json);
      })
      .catch(function () {
        e.polling = false;
        if (entries[id] !== e) return;
        if (++e.fails >= 3) fail(id, OFFLINE_MSG);
      });
  }

  function fail(id, msg) {
    var e = entries[id];
    if (!e) return;
    removeWaiting(id);
    e.state = "error";
    e.error = msg;
    e.message = msg;
    e.jobId = null;
    e.polling = false;
    changed(id);
    pump();
  }

  // ===== 4. polling =====
  function ensureTick() {
    if (!tickTimer) tickTimer = setTimeout(tick, POLL_MS);
  }
  function tick() {
    tickTimer = null;
    var again = waiting.length > 0;
    Object.keys(entries).forEach(function (id) {
      var e = entries[id];
      if (e.jobId && (e.state === "queued" || e.state === "running")) {
        again = true;
        if (!e.polling) poll(id);
      }
    });
    if (waiting.length) pump();
    if (again) ensureTick();
  }

  function poll(id) {
    var e = entries[id];
    if (!e || !e.jobId || e.polling) return;
    if (Date.now() - e.startedAt > STALE_MS) {
      fail(id, "This is taking too long. Please try again.");
      return;
    }
    e.polling = true;
    if (serverMode()) pollServer(id, e);
    else {
      e.polling = false;
      fail(id, OFFLINE_MSG);
    }
  }

  function expire(id, msg) {
    var e = entries[id];
    if (!e) return;
    delete entries[id];
    removeWaiting(id);
    save();
    var n = make("none");
    n.message = msg;
    entries[id] = n; // keeps the message for the tooltip; "none" is never persisted
    changed(id);
    pump();
  }

  loadInFlight();
  AQ.notesJobs = {
    status: status,
    start: start,
    subscribe: subscribe,
    urls: urls,
    draftUrl: draftUrl,
    retry: retry,
    local: local,
    pdf: pdf,
    readyIds: readyIds,
    LANG: LANG
  };

  // Other tabs saved notes: pick them up. Then wait for the API before posting anything.
  AQ.db.onChange(function (stores, fromOtherTab) {
    if (fromOtherTab && stores.indexOf("notes") >= 0) loadLocal().catch(function () {});
  });
  var api = AQ.api && AQ.api.ready ? AQ.api.ready() : Promise.resolve(false);
  Promise.all([loadLocal().catch(function () {}), api]).then(function () {
    apiSettled = true;
    pump();
    ensureTick();
  });
})();
