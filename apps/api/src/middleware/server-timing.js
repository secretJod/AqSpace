/* server-timing.js - measures every request: total time, time in SQLite and time waiting for the worker.

   What:  serverTiming(metrics) is middleware that opens a per-request timer (AsyncLocalStorage), adds a
          `Server-Timing: total;dur=12.3, db;dur=1.1, worker;dur=8.0` header just before the response headers go
          out, and records the total under the route pattern (e.g. "GET /api/v1/notes/:videoId") once the response
          finishes. timeDb(db) and timeFetch(fetch) add their durations to the current request's timer.
   Privacy: only the matched route pattern is used as the name, never the real path, so no id reaches the
          metrics. Requests that matched no route are grouped as "static" (UI files) or "unmatched".
   How it fits: app.js adds the middleware right after the security headers and wraps the database and the
          worker fetch with timeDb / timeFetch. Numbers go to services/metrics-service.js.
   Read next: services/metrics-service.js */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

const store = new AsyncLocalStorage();

/** Adds `ms` to the current request's bucket ("db" or "worker"); a no-op outside a request. */
function add(kind, ms) {
  const t = store.getStore();
  if (t) t[kind] += ms;
}

/** Route pattern of a finished request, e.g. "GET /api/v1/notes/:videoId"; never contains real ids. */
export function routeName(req) {
  if (req.route && typeof req.route.path === "string") return `${req.method} ${req.baseUrl}${req.route.path}`;
  if (req.method === "GET" && !req.originalUrl.startsWith("/api/")) return "GET static";
  return `${req.method} unmatched`;
}

/**
 * Middleware: Server-Timing header on every response and one latency sample per request.
 *
 * @param {{ record: Function }} metrics  services/metrics-service.js
 */
export function serverTiming(metrics) {
  return function timing(req, res, next) {
    const t = { start: performance.now(), db: 0, worker: 0 };
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      if (!res.headersSent) {
        const total = performance.now() - t.start;
        res.setHeader(
          "Server-Timing",
          `total;dur=${total.toFixed(1)}, db;dur=${t.db.toFixed(1)}, worker;dur=${t.worker.toFixed(1)}`
        );
      }
      return writeHead.apply(this, args);
    };
    res.on("finish", () => {
      if (req.path.startsWith("/dev/api/")) return; // tracker polling would drown the real numbers
      metrics.record("api", routeName(req), performance.now() - t.start, res.statusCode < 500);
    });
    store.run(t, next);
  };
}

/**
 * Wraps a fetch so its duration counts as "worker" time of the current request.
 *
 * @param {typeof fetch} fetchImpl
 * @returns {typeof fetch}
 */
export function timeFetch(fetchImpl) {
  return async function timedFetch(...args) {
    const started = performance.now();
    try {
      return await fetchImpl(...args);
    } finally {
      add("worker", performance.now() - started);
    }
  };
}

const STATEMENT_CALLS = new Set(["run", "get", "all", "iterate"]);

/**
 * Wraps a node:sqlite database so prepared statements and exec() count as "db" time of the current request.
 * Every other property passes straight through (bound to the real database).
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {import("node:sqlite").DatabaseSync}
 */
export function timeDb(db) {
  const timed = (fn, self) =>
    function (...args) {
      const started = performance.now();
      try {
        return fn.apply(self, args);
      } finally {
        add("db", performance.now() - started);
      }
    };
  const wrapStatement = (stmt) =>
    new Proxy(stmt, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        return STATEMENT_CALLS.has(prop) ? timed(v, target) : v.bind(target);
      }
    });
  return new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      if (prop === "prepare") return (...args) => wrapStatement(v.apply(target, args));
      if (prop === "exec") return timed(v, target);
      return v.bind(target);
    }
  });
}
