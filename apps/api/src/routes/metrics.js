/* metrics.js - POST /api/v1/metrics/web (anonymous browser timings) and GET /api/v1/metrics/summary (dev only).

   What:  the web app (js/core/perf.js) sends batches of speed numbers from real visits with sendBeacon; this
          route checks every field against an allowlist and records them in services/metrics-service.js.
          The summary shows p50/p75/p95/p99 per metric for 24 h and 7 d, API route latency since start, and the
          worker's own step timings (its GET /api/metrics).
   Privacy: a batch holds only a page label from a fixed list and numbers for fixed metric names. No user id,
          cookie, URL, video id or text is read or stored; anything else in the body is ignored. This route needs
          no login, so signed-out visits (the welcome page) count too.
   Limits: own rate limit (60 batches a minute per client), 4 KB body, at most 40 numbers per batch.
          The summary is mounted only when AQ_DEV_TOOLS is on and is hidden from the tunnel (localOnly), like /dev.
   How it fits: routes/index.js mounts it before authentication.
   Read next: services/metrics-service.js */
import express, { Router } from "express";
import { bad, HttpError } from "../utils/http-errors.js";
import { localOnly } from "../middleware/local-only.js";

/** Pages the app reports; anything else is refused. */
export const WEB_PAGES = Object.freeze([
  "welcome",
  "dashboard",
  "playlists",
  "player",
  "notes",
  "ai",
  "settings",
  "other"
]);

/** Metric name -> largest accepted value. Times are ms; CLS is the unitless layout-shift score. */
export const WEB_METRICS = Object.freeze({
  LCP: 120_000,
  FCP: 120_000,
  TTFB: 120_000,
  INP: 60_000,
  CLS: 10,
  "dashboard-rendered": 120_000,
  "import-fetch": 300_000,
  "notes-ready": 3_600_000,
  "ai-answer": 300_000,
  "smart-arrange": 3_600_000
});

const MAX_BATCH = 40;

/**
 * Validates one beacon body. Returns the samples to record, or throws a 400 HttpError.
 *
 * @param {unknown} body  parsed JSON: {page: string, metrics: [{name: string, value: number}]}
 * @returns {{ name: string, value: number }[]}  names are "<metric>" and "<page>:<metric>"; CLS is x1000
 */
export function parseWebBatch(body) {
  if (!body || typeof body !== "object") throw bad("Expected a JSON object.");
  const { page, metrics } = body;
  if (!WEB_PAGES.includes(page)) throw bad("Unknown page.");
  if (!Array.isArray(metrics) || metrics.length === 0 || metrics.length > MAX_BATCH) throw bad("Bad metrics list.");
  const out = [];
  for (const m of metrics) {
    const max = m && Object.hasOwn(WEB_METRICS, m.name) ? WEB_METRICS[m.name] : undefined;
    if (max === undefined || typeof m.value !== "number" || !Number.isFinite(m.value) || m.value < 0 || m.value > max)
      throw bad("Bad metric.");
    const value = m.name === "CLS" ? m.value * 1000 : m.value;
    out.push({ name: m.name, value }, { name: `${page}:${m.name}`, value });
  }
  return out;
}

/**
 * @param {object} deps
 * @param {object} deps.metrics  services/metrics-service.js
 * @param {object} deps.py  the worker client (summary only)
 * @param {Function} deps.limiter  rate limit for beacons
 * @param {boolean} deps.devTools  AQ_DEV_TOOLS: mounts the summary
 * @returns {import("express").Router}
 */
export function metricsRoutes({ metrics, py, limiter, devTools }) {
  const router = Router();
  // sendBeacon sends a string body as text/plain; both types are parsed as JSON.
  const parse = express.json({ limit: "4kb", type: ["application/json", "text/plain"] });

  /** POST /metrics/web {page, metrics:[{name, value}]} -> 204. 400 for anything off the allowlist. */
  router.post("/metrics/web", limiter, parse, (req, res) => {
    for (const s of parseWebBatch(req.body)) metrics.record("web", s.name, s.value);
    res.status(204).end();
  });

  /** GET /metrics/summary -> {windows: {"24h", "7d"}, apiSinceStart, worker}. Local machine only. */
  router.get("/metrics/summary", localOnly, async (_req, res, next) => {
    if (!devTools) return next(new HttpError(404, "Not found."));
    let worker = null;
    try {
      const answer = await py.json("/api/metrics", { timeout: 2000 });
      if (answer.status === 200) worker = answer.json;
    } catch {
      // worker offline: the rest of the summary still answers
    }
    res.json({ windows: metrics.summary(), apiSinceStart: metrics.live(), worker });
  });

  return router;
}
