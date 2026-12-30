/* =====================================================================================================
   perf.js - measures how fast the app feels on real visits and sends the numbers home (AQ.perf)

   What this file does:
     1. watches the browser's own speed signals with PerformanceObserver: LCP (largest content shown),
        FCP (first content shown), CLS (how much the layout jumped), INP (slowest reaction to a click or key)
        and TTFB (time until the server's first byte),
     2. lets features time their own moments: AQ.perf.start("notes-ready") returns a stop() function,
     3. collects everything in a small queue and sends it with navigator.sendBeacon to
        POST /api/v1/metrics/web when the tab is hidden or closed (one request, even if the page is unloading).

   Privacy:
     A batch holds a page label from a fixed list ("dashboard", "notes", ...) and numbers for fixed metric names.
     No URL, video or playlist id, title, note text or account detail is ever sent. The server refuses anything
     off its allowlist (apps/api/src/routes/metrics.js). Nothing is sent when the API is not reachable.

   How it fits:
     index.html loads it before boot.js so it sees the first paint. Features call AQ.perf.start(name) for:
     dashboard-rendered, import-fetch, notes-ready, ai-answer, smart-arrange.

   Public API:
     AQ.perf.start(name)   -> stop(ok = true)   ok=false drops the sample (a failed action is not a speed)
     AQ.perf.add(name, ms) -> void              add a value measured elsewhere
     AQ.perf.flush()       -> void              send what is queued now (tests and the perf script)
     AQ.perf.pageLabel()   -> string            the page label the next batch is filed under

   Start reading at:
     `observe()` below.
   ===================================================================================================== */
window.AQ = window.AQ || {};
(function () {
  "use strict";

  var ENDPOINT = "/api/v1/metrics/web";
  var MAX_QUEUE = 40; // the server accepts at most 40 numbers per batch
  var queue = [];
  var vitals = {}; // latest value of each web vital, sent once when the page is hidden
  var hasPerf = typeof performance !== "undefined" && typeof performance.now === "function";

  /** The current screen as a fixed label; never the address itself (it can hold ids). */
  function pageLabel() {
    var h = location.hash || "";
    if (/^#\/playlist\/[^/]+\/notes\//.test(h)) return "notes";
    if (/^#\/playlist\//.test(h)) return "player";
    if (/^#\/dashboard/.test(h)) return "dashboard";
    if (/^#\/ai/.test(h)) return "ai";
    if (/^#\/settings/.test(h)) return "settings";
    var st = AQ.boot && AQ.boot.status;
    if (st && st.authMode === "google" && !st.signedIn) return "welcome";
    return h === "" || h === "#/" ? "playlists" : "other";
  }

  function push(name, value) {
    if (typeof value !== "number" || !isFinite(value) || value < 0) return;
    if (queue.length >= MAX_QUEUE) flush();
    queue.push({ name: name, value: Math.round(value * 1000) / 1000 });
  }

  /** Sends the queue (plus the web vitals seen so far) in one beacon. */
  function flush() {
    Object.keys(vitals).forEach(function (k) {
      push(k, vitals[k]);
    });
    vitals = {};
    if (!queue.length) return;
    var batch = { page: pageLabel(), metrics: queue.splice(0, MAX_QUEUE) };
    var base = AQ.boot && typeof AQ.boot.base === "string" ? AQ.boot.base : null;
    if (base === null || !navigator.sendBeacon) return; // no API found: drop the numbers quietly
    try {
      // a plain string is sent as text/plain, so the browser needs no CORS preflight; the server parses it as JSON
      navigator.sendBeacon(base + ENDPOINT, JSON.stringify(batch));
    } catch {
      /* a lost measurement must never disturb the page */
    }
  }

  /** Starts a timer for one app moment; call the returned function when it is done. */
  function start(name) {
    var t0 = hasPerf ? performance.now() : Date.now();
    var stopped = false;
    return function stop(ok) {
      if (stopped) return;
      stopped = true;
      if (ok === false) return;
      push(name, (hasPerf ? performance.now() : Date.now()) - t0);
    };
  }

  // ----- the browser's own speed signals -----
  function observe(type, onEntry, extra) {
    try {
      var po = new PerformanceObserver(function (list) {
        list.getEntries().forEach(onEntry);
      });
      var opts = { type: type, buffered: true };
      Object.keys(extra || {}).forEach(function (k) {
        opts[k] = extra[k];
      });
      po.observe(opts);
    } catch {
      /* this browser does not know the entry type */
    }
  }

  if (typeof PerformanceObserver !== "undefined") {
    observe("largest-contentful-paint", function (e) {
      vitals.LCP = e.startTime;
    });
    observe("paint", function (e) {
      if (e.name === "first-contentful-paint") vitals.FCP = e.startTime;
    });
    // CLS: the largest "session window" of shifts (gaps < 1 s, window < 5 s), as the Web Vitals definition says
    var cls = 0,
      win = 0,
      winStart = 0,
      last = 0;
    observe("layout-shift", function (e) {
      if (e.hadRecentInput) return;
      if (win && e.startTime - last < 1000 && e.startTime - winStart < 5000) win += e.value;
      else {
        win = e.value;
        winStart = e.startTime;
      }
      last = e.startTime;
      if (win > cls) {
        cls = win;
        vitals.CLS = cls;
      }
    });
    // INP: the slowest interaction seen (a good approximation of the 98th percentile for short visits)
    observe(
      "event",
      function (e) {
        if (!e.interactionId) return;
        if (!vitals.INP || e.duration > vitals.INP) vitals.INP = e.duration;
      },
      { durationThreshold: 40 }
    );
  }
  try {
    var nav = performance.getEntriesByType("navigation")[0];
    if (nav) vitals.TTFB = Math.max(0, nav.responseStart - (nav.activationStart || 0));
  } catch {
    /* no navigation timing */
  }

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener("pagehide", flush);

  AQ.perf = {
    start: start,
    add: push,
    flush: flush,
    pageLabel: pageLabel
  };
})();
