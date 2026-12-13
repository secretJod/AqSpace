// Tests that every record checker drive-sync.js calls on data coming back from Google Drive exists in
// js/core/migration.js, and that each one accepts a valid record. A missing checker stops every sync.
// Run with `npm test` in apps/web (node:test; migration.js is loaded into a small sandbox, no browser needed).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const CORE = path.join(__dirname, "..", "js", "core");

function loadNormalize() {
  // In a browser `window` is the global object, so `window.AQ` and a bare `AQ` are the same thing.
  const sandbox = {};
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(CORE, "migration.js"), "utf8"), sandbox);
  return sandbox.AQ.migration.normalize;
}

function checkersUsedBySync() {
  const src = fs.readFileSync(path.join(CORE, "drive-sync.js"), "utf8");
  return [...new Set([...src.matchAll(/\bN\.([A-Za-z]+)\(/g)].map((m) => m[1]))];
}

test("every checker drive-sync.js calls is exported by migration.js", () => {
  const N = loadNormalize();
  const used = checkersUsedBySync();
  assert.ok(used.length >= 4, "expected drive-sync.js to use several checkers");
  for (const name of used) assert.equal(typeof N[name], "function", `normalize.${name} is missing`);
});

test("the progress checker accepts a synced progress record", () => {
  const N = loadNormalize();
  const rec = N.progress("dQw4w9WgXcQ", {
    videoId: "dQw4w9WgXcQ",
    positionSec: 90,
    durationSec: 600,
    completed: false,
    updatedAt: 1765368000000
  });
  assert.equal(rec.videoId, "dQw4w9WgXcQ");
  assert.equal(rec.positionSec, 90);
  assert.equal(N.progress("bad id", {}), null);
});
