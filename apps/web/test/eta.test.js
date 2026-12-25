// Tests for js/core/eta.js: the chip label and the tooltip come from the same estimate.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../js/core/eta.js");

const NOW = new Date(2026, 11, 24);

test("short estimates show a date and the same day count in the sentence", () => {
  const r = E.describe(5, NOW);
  assert.equal(r.days, 5);
  assert.equal(r.date.getDate(), 29);
  assert.match(r.long, /in about 5 days/);
  assert.ok(r.long.includes(r.short));
});

test("today and tomorrow read naturally", () => {
  assert.equal(E.describe(0, NOW).short, "Today");
  assert.match(E.describe(1, NOW).long, /^tomorrow/);
});

test("a date in another year includes the year", () => {
  assert.match(E.describe(40, NOW).short, /2027/);
});

test("very long estimates say over a year instead of a misleading date", () => {
  const r = E.describe(1863, NOW);
  assert.equal(r.short, "Over a year");
  assert.equal(r.date, null);
  assert.match(r.long, /over a year \(about 5 years\)/);
  assert.equal(E.describe(365, NOW).short, "Over a year");
});

test("bad values give null", () => {
  assert.equal(E.describe(NaN), null);
  assert.equal(E.describe(-3), null);
});
