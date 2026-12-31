/* perf.mjs - repeatable speed test of a running AQspace (npm run perf at the repo root).

   What:  opens each main screen in a fresh headless browser RUNS times, records the Web Vitals (LCP, FCP, CLS,
          INP, TTFB) and the navigation timings in the page, times the non-AI API routes, then prints a table of
          p50 / p95 per screen and fails (exit code 1) when a p95 is over its budget (BUDGETS below).
   Browser: the installed Google Chrome by default (nothing downloaded). Without Chrome, install Chromium inside
          the repo: PLAYWRIGHT_BROWSERS_PATH=.tools/playwright-browsers npx --prefix scripts/perf playwright-core install chromium
          and run with PERF_BROWSER=chromium.
   Settings (environment):
          PERF_URL    the app, default http://localhost:5180
          PERF_RUNS   loads per screen, default 5
          PERF_PAGES  comma-separated hash routes, default "#/,#/dashboard,#/ai,#/settings"; add a notes page such
                      as "#/playlist/<id>/notes/<videoId>" when that profile has one (a fresh profile has no data)
   Read next: docs/architecture.md, "Performance and monitoring". */
import { chromium } from "playwright-core";

const BASE = (process.env.PERF_URL || "http://localhost:5180").replace(/\/$/, "");
const RUNS = Math.max(1, Number(process.env.PERF_RUNS || 5));
const PAGES = (process.env.PERF_PAGES || "#/,#/dashboard,#/ai,#/settings").split(",").map((s) => s.trim());
const API_ROUTES = ["/api/v1/health", "/api/v1/auth/status", "/api/v1/me", "/api/v1/ai/quota"];
const API_RUNS = 30;

/** p95 budgets. Web Vitals use Google's "good" thresholds; API is for routes that do no AI work. */
export const BUDGETS = { LCP: 2500, FCP: 1800, CLS: 0.1, INP: 200, TTFB: 800, api: 300 };

/** Runs in the page before any app script: the same observers as apps/web/js/core/perf.js. */
function vitalsProbe() {
  const v = { CLS: 0, INP: 0 };
  window.__perf = v;
  const on = (type, fn, extra = {}) => {
    try {
      new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true, ...extra });
    } catch {
      /* unsupported */
    }
  };
  on("largest-contentful-paint", (e) => (v.LCP = e.startTime));
  on("paint", (e) => e.name === "first-contentful-paint" && (v.FCP = e.startTime));
  on("layout-shift", (e) => !e.hadRecentInput && (v.CLS += e.value));
  on("event", (e) => e.interactionId && (v.INP = Math.max(v.INP, e.duration)), { durationThreshold: 16 });
}

const pct = (vals, p) => {
  const s = [...vals].sort((a, b) => a - b);
  return s.length ? s[Math.max(0, Math.ceil((s.length * p) / 100) - 1)] : NaN;
};
const fmt = (name, v) => (Number.isNaN(v) ? "-" : name === "CLS" ? v.toFixed(3) : `${Math.round(v)}ms`);

async function measurePage(browser, route) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
  await context.addInitScript(vitalsProbe);
  const page = await context.newPage();
  await page.goto(BASE + "/" + route, { waitUntil: "networkidle", timeout: 30_000 });
  // one real click on an empty spot so INP has an interaction to measure
  await page.mouse.click(4, 4);
  await page.waitForTimeout(400);
  const out = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    return {
      ...window.__perf,
      TTFB: nav ? nav.responseStart : undefined,
      DOMReady: nav ? nav.domContentLoadedEventEnd : undefined,
      Load: nav ? nav.loadEventEnd : undefined
    };
  });
  await context.close();
  return out;
}

async function measureApi(route) {
  const times = [];
  for (let i = 0; i < API_RUNS; i++) {
    const t0 = performance.now();
    const res = await fetch(BASE + route);
    await res.arrayBuffer();
    times.push(performance.now() - t0);
  }
  return times;
}

async function main() {
  const browserName = process.env.PERF_BROWSER || "chrome";
  const browser = await chromium.launch(browserName === "chrome" ? { channel: "chrome" } : {});
  const metrics = ["LCP", "FCP", "CLS", "INP", "TTFB", "DOMReady", "Load"];
  const failures = [];
  console.log(`AQspace speed test: ${BASE}, ${RUNS} runs per screen\n`);
  console.log(["screen".padEnd(14), ...metrics.map((m) => `${m} p50/p95`.padEnd(20))].join(""));

  for (const route of PAGES) {
    const samples = [];
    for (let i = 0; i < RUNS; i++) samples.push(await measurePage(browser, route));
    const cells = metrics.map((m) => {
      const vals = samples.map((s) => s[m]).filter((x) => typeof x === "number");
      const p95 = pct(vals, 95);
      if (BUDGETS[m] !== undefined && p95 > BUDGETS[m])
        failures.push(`${route} ${m} p95 ${fmt(m, p95)} is over the budget of ${fmt(m, BUDGETS[m])}`);
      return `${fmt(m, pct(vals, 50))} / ${fmt(m, p95)}`.padEnd(20);
    });
    console.log([route.padEnd(14), ...cells].join(""));
  }
  await browser.close();

  console.log(`\nAPI (non-AI routes, ${API_RUNS} calls each)`);
  for (const route of API_ROUTES) {
    const t = await measureApi(route);
    const p95 = pct(t, 95);
    if (p95 > BUDGETS.api) failures.push(`${route} p95 ${fmt("", p95)} is over the budget of ${BUDGETS.api}ms`);
    console.log(`${route.padEnd(24)} p50 ${fmt("", pct(t, 50)).padEnd(8)} p95 ${fmt("", p95)}`);
  }

  console.log(`\nBudgets (p95): ${Object.entries(BUDGETS).map(([k, v]) => `${k} ${fmt(k, v)}`).join(", ")}`);
  if (failures.length) {
    console.log("\nOVER BUDGET:\n  " + failures.join("\n  "));
    process.exit(1);
  }
  console.log("\nAll screens and API routes are within budget.");
}

main().catch((e) => {
  console.error("The speed test could not run:", e.message);
  console.error("Is the app running at " + BASE + "? (docker compose up -d)");
  process.exit(2);
});
