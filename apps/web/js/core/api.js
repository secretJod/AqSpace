/* =====================================================================================================
   api.js - the connection to the API server (AQ.api)

   What this file does:
     Talks to the HTTP API (apps/api, under /api/v1). The server no longer keeps playlists, progress,
     notes or AI keys: they live in this browser (core/db.js). What is left for the server is the session,
     the YouTube import, the shared notes cache and the AI calls. This file
       1. knows where the API is (AQ.boot found it) and whether it is reachable,
       2. sends JSON requests with one timeout policy and stops all traffic after a 401 auth_required,
       3. attaches the user's own AI key to the requests that need one, in the X-AQ-AI-Key and
          X-AQ-Groq-Key headers (never in a body, a URL or a log),
       4. reads gzip notes files (application/gzip, the stored file byte for byte) with AQ.gzip,
       5. reads the app version and commit from GET /api/v1/health for the footer and Settings.

     Accounts on a shared browser:
       When the tab is shown again, this file checks that the session is still the account whose
       database this page uses (AQ.storage.matches). If someone else signed in meanwhile, the page reloads
       into that account's own, separate database.

   How it fits:
     Loaded by boot.js after store.js, once the account is known. notes-jobs.js, import-playlist.js,
     smart-arrange.js, ai-assistant.js, ai-keys.js, settings-view.js and profile.js use it. A 401
     {code:"auth_required"} calls AQ.profile.authRequired() (profile.js shows the sign-in screen).

   Public API:
     AQ.api.ready()      -> Promise<boolean>   resolves once the first probe finished
     AQ.api.available()  -> boolean            server reachable
     AQ.api.base         -> "" | "http://127.0.0.1:5180"
     AQ.api.request(method, path, body, opts) -> Promise<{status, json}>
     AQ.api.fetchRaw(method, path, body, opts) -> Promise<Response>   for gzip and PDF bodies
     AQ.api.keyHeaders(provider, opts) -> Promise<object>  the X-AQ-* headers for the user's own key
     AQ.api.readNotes(res, cacheKey?) -> Promise<envelope>  unpack and check a gzip notes file
     AQ.api.health()     -> Promise<object|null>  GET /health, read once per page
     AQ.api.flush()      -> Promise            kept for callers; nothing is queued any more
     AQ.api.signedOut()  -> boolean            a call returned 401 auth_required

   Start reading at:
     `req()`, then `keyHeaders()`. Next file: features/profile/profile.js.
   ===================================================================================================== */
(function () {
  "use strict";

  var api = { base: "" };
  var state = { ok: false, settled: false, connecting: false };
  var readyP = null;
  var healthP = null;

  /* ---------- signed-out handling: any 401 {code:"auth_required"} stops all traffic once and tells profile.js ---------- */
  var authLost = false;
  function authRequired() {
    if (authLost) return;
    authLost = true;
    state.ok = false;
    if (window.AQ && AQ.profile && AQ.profile.authRequired) AQ.profile.authRequired();
  }
  var AUTH_401 = { status: 401, json: { code: "auth_required" } };

  /* fetch with a timeout (15 s by default) so a hung server never leaves the UI waiting forever. */
  function send(method, path, body, opts) {
    opts = opts || {};
    var base = opts.base != null ? opts.base : api.base;
    var ctl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (ctl) ctl.abort();
    }, opts.timeout || 15000);
    var headers = {};
    Object.keys(opts.headers || {}).forEach(function (k) {
      headers[k] = opts.headers[k];
    });
    var payload;
    if (body instanceof Blob) {
      payload = body;
      if (!headers["Content-Type"]) headers["Content-Type"] = body.type || "application/octet-stream";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    return fetch(base + path, {
      method: method,
      cache: "no-store",
      keepalive: !!opts.keepalive,
      headers: headers,
      body: payload,
      signal: ctl ? ctl.signal : undefined
    }).finally(function () {
      clearTimeout(timer);
    });
  }

  // One wrapper for every JSON call: JSON in and out, no HTTP cache, a timeout and the 401 handling.
  function req(method, path, body, opts) {
    opts = opts || {};
    if (authLost && !opts.authFree) return Promise.resolve(AUTH_401); // signed out: stop polling and writes
    return send(method, path, body, opts).then(function (res) {
      if (res.status === 204) return { status: 204, json: null };
      return res
        .json()
        .catch(function () {
          return null;
        })
        .then(function (j) {
          if (res.status === 401 && !opts.authFree && j && j.code === "auth_required") authRequired();
          return { status: res.status, json: j };
        });
    });
  }

  // ===== 2. AI keys travel with the request =====
  /**
   * The headers that carry the user's own AI key for one request. Keys come from IndexedDB (aiKeys store)
   * and are only ever put in these headers. A missing key sends no header: the server then uses its own
   * key for that provider when it has one, or answers 409 ai_key_required.
   * @param {string|null} provider The provider the request uses ("gemini", "groq", ...).
   * @param {{groq?: boolean}} [opts] groq: also send the Groq key (transcription fallback) when there is one.
   * @returns {Promise<object>} {"X-AQ-AI-Key"?: string, "X-AQ-Groq-Key"?: string}. Never rejects.
   */
  function keyHeaders(provider, opts) {
    opts = opts || {};
    var want = [];
    if (provider) want.push(provider);
    if (opts.groq && provider !== "groq") want.push("groq");
    return Promise.all(
      want.map(function (p) {
        return AQ.db.get("aiKeys", p).catch(function () {
          return null;
        });
      })
    ).then(function (rows) {
      var h = {};
      if (rows[0] && rows[0].key) h["X-AQ-AI-Key"] = rows[0].key;
      var groq = provider === "groq" ? rows[0] : rows[1];
      if (opts.groq && groq && groq.key) h["X-AQ-Groq-Key"] = groq.key;
      return h;
    });
  }

  // ===== 3. notes files =====
  /**
   * Unpack a gzip notes file from the API and check it is the notes that were asked for.
   * @param {Response} res A 200 response with Content-Type application/gzip.
   * @param {string} [expectedKey] The cache key the caller expects (also read from X-AQ-Notes-Key).
   * @returns {Promise<{cache_key: string, video_id: string, language: string, format_version: string,
   *   notes: object}>} Rejects when the file cannot be read or is not the expected envelope.
   */
  function readNotes(res, expectedKey) {
    var headerKey = res.headers.get("X-AQ-Notes-Key") || "";
    return AQ.gzip.readJson(res).then(function (env) {
      if (!env || env.schema !== "aqspace.notes-cache" || !env.notes || typeof env.notes !== "object")
        throw new Error("not a notes file");
      var want = expectedKey || headerKey;
      if (want && env.cache_key !== want) throw new Error("notes file does not match");
      return env;
    });
  }

  // ===== 4. finding the server and checking the account =====
  /* Privacy between accounts on a shared browser: this page's database belongs to the account the page
     started with. If the session now belongs to someone else, reload so the page opens their own database.
     Resolves true when the account is unchanged. */
  var switching = false;
  function sameAccount() {
    return req("GET", "/api/v1/auth/status", undefined, { authFree: true, timeout: 5000 }).then(function (r) {
      if (r.status !== 200 || !r.json) throw new Error("status failed");
      if (AQ.storage.matches(r.json)) return true;
      if (!switching) {
        switching = true;
        state.ok = false;
        location.reload();
      }
      return false;
    });
  }

  function connect(first) {
    var found = first ? Promise.resolve(AQ.boot.base) : AQ.boot.findServer();
    return found.then(
      function (base) {
        state.settled = true;
        if (base === null) {
          state.ok = false;
          return false;
        }
        api.base = base;
        state.ok = true;
        AQ.db.persist(); // ask once that the browser keeps this account's data under storage pressure
        return true;
      },
      function () {
        state.settled = true;
        state.ok = false;
        return false;
      }
    );
  }

  /**
   * Nothing is queued any more (the server keeps no playlists); kept so older callers still chain on it.
   * @returns {Promise<void>}
   */
  api.flush = function () {
    return Promise.resolve();
  };
  /**
   * @returns {boolean} True when the server answered.
   */
  api.available = function () {
    return state.ok;
  };
  /**
   * JSON request against the API for other modules (notes, import, smart arrange, profile).
   * After a 401 auth_required every call short-circuits to that 401, unless opts.authFree is set (for /auth/*).
   * @param {string} method HTTP method.
   * @param {string} path Path starting with /api/v1/.
   * @param {*} [body] Sent as JSON when defined (a Blob is sent as it is, with its own type).
   * @param {{timeout?: number, authFree?: boolean, keepalive?: boolean, base?: string, headers?: object}} [opts]
   * @returns {Promise<{status: number, json: *}>} Rejects on network failure or timeout.
   */
  api.request = function (method, path, body, opts) {
    return req(method, path, body, opts);
  };
  /**
   * Like request(), but resolves the raw Response, for gzip notes files and PDFs.
   * @param {string} method
   * @param {string} path
   * @param {*} [body]
   * @param {object} [opts] Same as request().
   * @returns {Promise<Response>} A signed-out page resolves a synthetic 401 Response.
   */
  api.fetchRaw = function (method, path, body, opts) {
    if (authLost && !(opts && opts.authFree))
      return Promise.resolve(new Response(JSON.stringify(AUTH_401.json), { status: 401 }));
    return send(method, path, body, opts).then(function (res) {
      if (res.status === 401) authRequired();
      return res;
    });
  };
  api.keyHeaders = keyHeaders;
  api.readNotes = readNotes;
  /**
   * The server's version and commit, read once per page (the footer and Settings show them).
   * @returns {Promise<{version?: string, commit?: string, notesFormat?: string, worker?: object}|null>}
   *   null when the server cannot be reached. Never rejects.
   */
  api.health = function () {
    if (healthP) return healthP;
    healthP = api
      .ready()
      .then(function (ok) {
        if (!ok) return null;
        return req("GET", "/api/v1/health", undefined, { authFree: true, timeout: 5000 }).then(function (r) {
          return r.status === 200 && r.json ? r.json : null;
        });
      })
      .catch(function () {
        return null;
      })
      .then(function (h) {
        if (!h) healthP = null; // try again next time
        return h;
      });
    return healthP;
  };
  /**
   * @returns {boolean} True once a call returned 401 auth_required (all requests then short-circuit).
   */
  api.signedOut = function () {
    return authLost;
  };
  /**
   * @returns {Promise<boolean>} Resolves once the first probe finished: true when connected.
   */
  api.ready = function () {
    return readyP || Promise.resolve(false);
  };

  /* try again when the browser comes back online / the tab is shown and the last attempt failed */
  function retry() {
    if (authLost || state.ok || !state.settled || state.connecting) return;
    state.connecting = true;
    readyP = connect(false).then(function (ok) {
      state.connecting = false;
      return ok;
    });
  }
  /* With Google sign-in, another tab may have signed out and signed someone else in while this tab was
     hidden. Check when the tab is shown again; sameAccount() reloads into the right account if it changed. */
  function recheckAccount() {
    if (authLost || !state.ok || !AQ.boot.status || AQ.boot.status.authMode !== "google") return;
    sameAccount().catch(function () {
      /* server busy or offline: the next check tries again */
    });
  }
  window.addEventListener("online", retry);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") {
      recheckAccount();
      retry();
    }
  });

  readyP = connect(true);
  window.AQ = window.AQ || {};
  AQ.api = api;
})();
