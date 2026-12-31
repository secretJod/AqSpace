/* metrics.test.js - speed metrics: histogram percentiles, the web beacon route, the dev summary and Server-Timing. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "../src/db/database.js";
import { createMetricsService, bucketOf, bucketValue } from "../src/services/metrics-service.js";
import { parseWebBatch } from "../src/routes/metrics.js";
import { startApp } from "./helpers.js";

const SQL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sql");
function memDb() {
  const db = new DatabaseSync(":memory:");
  migrate(db, SQL);
  return db;
}

test("buckets are within 5% of the value", () => {
  for (const v of [1, 10, 99, 1234, 60_000]) {
    const up = bucketValue(bucketOf(v));
    assert.ok(up >= v && up <= v * 1.06 + 1, `${v} -> ${up}`);
  }
});

test("summary reports percentiles, counts and error rate per window", () => {
  let now = Date.UTC(2026, 11, 1, 12);
  const m = createMetricsService({ db: memDb(), clock: () => now, flushMs: 0 });
  for (let v = 1; v <= 100; v++) m.record("api", "GET /api/v1/health", v, v <= 98);
  m.record("web", "LCP", 1800);
  m.record("web", "CLS", 50); // 0.05 x1000
  const s = m.summary()["24h"];
  const h = s.api["GET /api/v1/health"];
  assert.equal(h.count, 100);
  assert.equal(h.errorRate, 0.02);
  assert.ok(Math.abs(h.p50 - 50) <= 3 && Math.abs(h.p95 - 95) <= 5, JSON.stringify(h));
  assert.ok(Math.abs(s.web.CLS.p50 - 0.05) < 0.003);
  assert.equal(m.live()["GET /api/v1/health"].count, 100);

  now += 2 * 24 * 3_600_000; // two days later: gone from 24h, still in 7d
  const later = m.summary();
  assert.equal(later["24h"].web.LCP, undefined);
  assert.equal(later["7d"].web.LCP.count, 1);
});

test("old rows are pruned after 8 days", () => {
  let now = Date.UTC(2026, 11, 1);
  const db = memDb();
  const m = createMetricsService({ db, clock: () => now, flushMs: 0 });
  m.record("web", "LCP", 100);
  m.flush();
  now += 9 * 24 * 3_600_000;
  m.record("web", "FCP", 100);
  m.flush();
  assert.deepEqual(
    db
      .prepare("SELECT name FROM perf_histogram")
      .all()
      .map((r) => r.name),
    ["FCP"]
  );
});

test("parseWebBatch accepts only allowlisted pages, names and ranges", () => {
  const out = parseWebBatch({ page: "dashboard", metrics: [{ name: "CLS", value: 0.1 }], url: "ignored" });
  assert.deepEqual(out, [
    { name: "CLS", value: 100 },
    { name: "dashboard:CLS", value: 100 }
  ]);
  for (const body of [
    null,
    { page: "/watch?v=abc", metrics: [{ name: "LCP", value: 1 }] },
    { page: "dashboard", metrics: [{ name: "my-note-title", value: 1 }] },
    { page: "dashboard", metrics: [{ name: "LCP", value: -1 }] },
    { page: "dashboard", metrics: [{ name: "LCP", value: "1" }] },
    { page: "dashboard", metrics: [{ name: "__proto__", value: 1 }] },
    { page: "dashboard", metrics: Array.from({ length: 41 }, () => ({ name: "LCP", value: 1 })) }
  ])
    assert.throws(() => parseWebBatch(body), /./);
});

test("POST /metrics/web takes a text/plain beacon without login; summary is local only", async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const res = await fetch(app.base + "/api/v1/metrics/web", {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ page: "notes", metrics: [{ name: "LCP", value: 900 }] })
  });
  assert.equal(res.status, 204);
  const bad = await fetch(app.base + "/api/v1/metrics/web", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ page: "notes", metrics: [{ name: "LCP", value: 1e9 }] })
  });
  assert.equal(bad.status, 400);

  const sum = await (await fetch(app.base + "/api/v1/metrics/summary")).json();
  assert.equal(sum.windows["24h"].web["notes:LCP"].count, 1);
  assert.ok(sum.apiSinceStart["POST /api/v1/metrics/web"].count >= 1);

  const viaTunnel = await fetch(app.base + "/api/v1/metrics/summary", { headers: { "CF-Ray": "x" } });
  assert.equal(viaTunnel.status, 404);
});

test("responses carry Server-Timing with total, db and worker", async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const res = await fetch(app.base + "/api/v1/health?deep=1");
  const header = res.headers.get("server-timing");
  assert.match(header, /^total;dur=[\d.]+, db;dur=[\d.]+, worker;dur=[\d.]+$/);
  const worker = Number(/worker;dur=([\d.]+)/.exec(header)[1]);
  assert.ok(worker > 0, header);
});
