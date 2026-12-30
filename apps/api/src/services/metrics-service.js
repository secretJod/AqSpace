/* metrics-service.js - speed measurements: API request latency and real-visit browser timings.

   What:  record(source, name, value, ok) adds one sample to an in-memory hourly histogram; flush() writes it to
          the perf_histogram table (sql/011_perf_metrics.sql) and deletes rows older than 8 days; summary() reads
          p50/p75/p95/p99, count and error rate per metric for the last 24 hours and 7 days. live() returns the
          same numbers for API routes since the process started, without touching the database.
   Why histograms: percentiles over days need either every sample or a histogram. Log-scale buckets (about 5%
          wide) keep storage tiny and bounded while the percentiles stay within a few percent of the truth.
   Privacy: names are fixed labels from code (route patterns such as "GET /api/v1/notes/:videoId", metric names
          such as "LCP"). Callers must never pass ids, URLs or user text; routes/metrics.js validates web names
          against an allowlist.
   How it fits: created in app.js; used by middleware/server-timing.js (API) and routes/metrics.js (web + summary).
   Read next: middleware/server-timing.js */

const HOUR = 3_600_000;
const KEEP_MS = 8 * 24 * HOUR;
const GROWTH = 1.05;
const LOG_GROWTH = Math.log(GROWTH);
/** Most distinct (source, name) pairs kept in memory between flushes; protects against unbounded growth. */
const MAX_SERIES = 500;

/** Bucket index of a non-negative value: bucket b holds values in (GROWTH^(b-1) - 1, GROWTH^b - 1]. */
export function bucketOf(value) {
  return Math.max(0, Math.ceil(Math.log(Math.max(0, value) + 1) / LOG_GROWTH));
}

/** Upper bound of a bucket (what a percentile that lands in it reports). */
export function bucketValue(bucket) {
  return GROWTH ** bucket - 1;
}

/**
 * Percentile from a histogram.
 *
 * @param {Map<number, number>} counts  bucket -> count
 * @param {number} total  sum of counts
 * @param {number} p  0-100
 * @returns {number}
 */
export function histogramPercentile(counts, total, p) {
  if (!total) return 0;
  const rank = Math.max(1, Math.ceil((total * p) / 100));
  let seen = 0;
  for (const b of [...counts.keys()].sort((x, y) => x - y)) {
    seen += counts.get(b);
    if (seen >= rank) return bucketValue(b);
  }
  return 0;
}

/**
 * Builds the metrics service.
 *
 * @param {object} deps
 * @param {import("node:sqlite").DatabaseSync} deps.db
 * @param {() => number} [deps.clock]  current time in ms
 * @param {number} [deps.flushMs]  how often pending samples are written (0 = only on flush()/summary())
 * @returns {{ record: Function, flush: Function, summary: Function, live: Function, stop: Function }}
 */
export function createMetricsService({ db, clock = Date.now, flushMs = 60_000 }) {
  /** key "hour|source|name|bucket" -> {count, errors}: samples not yet in the database. */
  let pending = new Map();
  const series = new Set();
  /** API latencies since start: name -> {counts: Map, total, errors}. */
  const sinceStart = new Map();

  const upsert = db.prepare(
    `INSERT INTO perf_histogram (hour, source, name, bucket, count, errors) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (hour, source, name, bucket) DO UPDATE SET count = count + excluded.count, errors = errors + excluded.errors`
  );
  const prune = db.prepare("DELETE FROM perf_histogram WHERE hour < ?");
  const readSince = db.prepare(
    "SELECT source, name, bucket, SUM(count) AS count, SUM(errors) AS errors FROM perf_histogram WHERE hour >= ? GROUP BY source, name, bucket"
  );

  /**
   * Adds one sample.
   *
   * @param {"web"|"api"} source
   * @param {string} name   a fixed label (never user data)
   * @param {number} value  milliseconds (CLS is stored x1000 by the caller)
   * @param {boolean} [ok]  false counts the sample as an error
   */
  function record(source, name, value, ok = true) {
    if (!Number.isFinite(value) || value < 0) return;
    const id = source + "|" + name;
    if (!series.has(id)) {
      if (series.size >= MAX_SERIES) return;
      series.add(id);
    }
    const bucket = bucketOf(value);
    const hour = Math.floor(clock() / HOUR) * HOUR;
    const key = `${hour}|${id}|${bucket}`;
    const cell = pending.get(key) || { count: 0, errors: 0 };
    cell.count += 1;
    if (!ok) cell.errors += 1;
    pending.set(key, cell);

    if (source === "api") {
      const s = sinceStart.get(name) || { counts: new Map(), total: 0, errors: 0 };
      s.counts.set(bucket, (s.counts.get(bucket) || 0) + 1);
      s.total += 1;
      if (!ok) s.errors += 1;
      sinceStart.set(name, s);
    }
  }

  /** Writes pending samples in one transaction and drops rows older than 8 days. Never throws. */
  function flush() {
    if (!pending.size) return;
    const batch = pending;
    pending = new Map();
    series.clear();
    try {
      db.exec("BEGIN");
      for (const [key, cell] of batch) {
        const [hour, source, name, bucket] = splitKey(key);
        upsert.run(hour, source, name, bucket, cell.count, cell.errors);
      }
      prune.run(clock() - KEEP_MS);
      db.exec("COMMIT");
    } catch {
      try {
        db.exec("ROLLBACK");
      } catch {
        // nothing was open
      }
    }
  }

  /** "hour|source|name|bucket" -> parts; the name itself may contain "|"-free text only, but split from both ends. */
  function splitKey(key) {
    const first = key.indexOf("|");
    const second = key.indexOf("|", first + 1);
    const last = key.lastIndexOf("|");
    return [
      Number(key.slice(0, first)),
      key.slice(first + 1, second),
      key.slice(second + 1, last),
      Number(key.slice(last + 1))
    ];
  }

  function stats(counts, total, errors) {
    const round = (v) => Math.round(v * 10) / 10;
    return {
      count: total,
      errorRate: total ? Math.round((errors / total) * 1000) / 1000 : 0,
      p50: round(histogramPercentile(counts, total, 50)),
      p75: round(histogramPercentile(counts, total, 75)),
      p95: round(histogramPercentile(counts, total, 95)),
      p99: round(histogramPercentile(counts, total, 99))
    };
  }

  function window(sinceMs) {
    const groups = { web: new Map(), api: new Map() };
    for (const row of readSince.all(Math.floor(sinceMs / HOUR) * HOUR)) {
      const g = groups[row.source];
      if (!g) continue;
      const s = g.get(row.name) || { counts: new Map(), total: 0, errors: 0 };
      s.counts.set(row.bucket, Number(row.count));
      s.total += Number(row.count);
      s.errors += Number(row.errors);
      g.set(row.name, s);
    }
    const out = {};
    for (const [source, g] of Object.entries(groups)) {
      out[source] = {};
      for (const name of [...g.keys()].sort()) {
        const s = g.get(name);
        out[source][name] = stats(s.counts, s.total, s.errors);
        if (source === "web" && /(^|:)CLS$/.test(name)) {
          for (const p of ["p50", "p75", "p95", "p99"]) out[source][name][p] = Math.round(out[source][name][p]) / 1000;
        }
      }
    }
    return out;
  }

  /** {"24h": {web, api}, "7d": {web, api}}; flushes first so the newest samples count. */
  function summary() {
    flush();
    const now = clock();
    return { "24h": window(now - 24 * HOUR), "7d": window(now - 7 * 24 * HOUR) };
  }

  /** API route latencies since the process started (in memory only). */
  function live() {
    const out = {};
    for (const name of [...sinceStart.keys()].sort()) {
      const s = sinceStart.get(name);
      out[name] = stats(s.counts, s.total, s.errors);
    }
    return out;
  }

  const timer = flushMs > 0 ? setInterval(flush, flushMs) : null;
  if (timer) timer.unref();

  /** Stops the flush timer and writes what is pending (server shutdown, tests). */
  function stop() {
    if (timer) clearInterval(timer);
    flush();
  }

  return { record, flush, summary, live, stop };
}
