// Tests for js/features/dashboard/chart-geometry.js: canvas radii are never negative or NaN.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../js/features/dashboard/chart-geometry.js");

test("normal radii just lose the inset", () => {
  assert.equal(G.safeRadius(40, 5), 35);
  assert.equal(G.safeRadius(40), 40);
});

test("a tiny chart area never gives a negative radius", () => {
  assert.equal(G.safeRadius(2.76, 5), 0);
  assert.equal(G.safeRadius(-3), 0);
  assert.equal(G.safeRadius(0, 5, 1), 1);
});

test("missing or broken values fall back to the floor", () => {
  assert.equal(G.safeRadius(undefined, 5), 0);
  assert.equal(G.safeRadius(NaN), 0);
  assert.equal(G.safeRadius(Infinity, 5, 2), 2);
});
