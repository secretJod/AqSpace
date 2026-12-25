// Tests for js/core/quota.js: reading the free daily AI limits and formatting the wait.
// Run with `npm test` in apps/web (node:test, no browser needed: the helpers are pure).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Q = require("../js/core/quota.js");

test("formatWait rounds the way a person would say it", () => {
  assert.equal(Q.formatWait(10), "in a moment");
  assert.equal(Q.formatWait(50), "in 1 minute");
  assert.equal(Q.formatWait(5 * 60), "in 5 minutes");
  assert.equal(Q.formatWait(60 * 60), "in 1 hour");
  assert.equal(Q.formatWait(90 * 60), "in 1 hour 30 minutes");
  assert.equal(Q.formatWait(2 * 3600 + 60), "in 2 hours 1 minute");
  assert.equal(Q.formatWait(5 * 3600 + 20 * 60), "in about 5 hours");
});

test("formatWait copes with missing or bad values", () => {
  assert.equal(Q.formatWait(undefined), "later today");
  assert.equal(Q.formatWait(-5), "later today");
  assert.equal(Q.formatWait("abc"), "later today");
  assert.equal(Q.formatWait("120"), "in 2 minutes");
});

test("isExhausted only matches the quota code on a 429", () => {
  assert.equal(Q.isExhausted(429, { code: "server_quota_exhausted" }), true);
  assert.equal(Q.isExhausted(429, { error: "busy" }), false);
  assert.equal(Q.isExhausted(429, null), false);
  assert.equal(Q.isExhausted(409, { code: "server_quota_exhausted" }), false);
});

test("exhaustedText names the task and the wait", () => {
  const t = Q.exhaustedText({ task: "notes", retryAfterSec: 600 });
  assert.match(t, /today's free new notes/);
  assert.match(t, /in 10 minutes/);
  assert.match(t, /Gemini key/);
  assert.match(Q.exhaustedText(null), /AI requests.*later today/);
});

test("taskLine shows what is left and the next refill", () => {
  assert.deepEqual(Q.taskLine({ remaining: 5, capacity: 5, nextTokenInSec: 0 }), {
    unlimited: false,
    text: "5 of 5 left today"
  });
  assert.deepEqual(Q.taskLine({ remaining: 2, capacity: 5, nextTokenInSec: 3600 }), {
    unlimited: false,
    text: "2 of 5 left today · next free use in 1 hour"
  });
  assert.equal(Q.taskLine({ remaining: 9, capacity: 5 }).text, "5 of 5 left today");
});

test("taskLine treats capacity 0 or remaining null as no limit", () => {
  assert.equal(Q.taskLine({ remaining: null, capacity: 0 }).unlimited, true);
  assert.equal(Q.taskLine({ remaining: null, capacity: 5 }).unlimited, true);
  assert.equal(Q.taskLine(null).text, "No daily limit");
});
