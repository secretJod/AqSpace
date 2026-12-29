// Tests for js/core/watch-time.js: watched time counts playback, not seeking.
// Run with `npm test` in apps/web (node:test, no browser needed).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const W = require("../js/core/watch-time.js");

const HOUR = 3600;
const COURSE = 4 * HOUR;

/* Plays from `from` to `to` with one report per second, like the player does. */
function play(rec, from, to, dur) {
  let r = W.advance(rec, { pos: from, dur: dur }, 0, 1);
  for (let t = from + 1; t <= to; t++) r = W.advance(r, { pos: t, dur: dur }, 0, t);
  return r;
}

test("normal playback adds up the seconds played", () => {
  const r = play(null, 0, 600, COURSE);
  assert.equal(r.watched, 600);
  assert.equal(r.pos, 600);
  assert.equal(r.done, false);
});

test("seeking far ahead moves the resume position but adds no watched time", () => {
  let r = play(null, 0, 60, COURSE);
  r = W.advance(r, { pos: 2 * HOUR + 14 * 60 + 18, dur: COURSE }, 0, 100);
  assert.equal(r.pos, 8058);
  assert.equal(r.watched, 60);
  assert.equal(r.done, false);
});

test("seeking backwards adds nothing, and replaying the same part adds again", () => {
  let r = play(null, 0, 100, COURSE);
  r = W.advance(r, { pos: 50, dur: COURSE }, 0, 200);
  assert.equal(r.watched, 100);
  r = play(r, 50, 100, COURSE);
  assert.equal(r.watched, 150);
});

test("a step of a few seconds (faster playback, a missed report) still counts", () => {
  let r = W.advance(null, { pos: 0, dur: COURSE }, 0, 1);
  r = W.advance(r, { pos: W.MAX_STEP, dur: COURSE }, 0, 2);
  assert.equal(r.watched, W.MAX_STEP);
  r = W.advance(r, { pos: r.pos + W.MAX_STEP + 1, dur: COURSE }, 0, 3);
  assert.equal(r.watched, W.MAX_STEP);
});

test("a video is finished at 95% watched, never by jumping to the end", () => {
  let r = play(null, 0, 10, 600);
  r = W.advance(r, { ended: true, dur: 600 }, 0, 20);
  assert.equal(r.done, false);
  assert.equal(r.pos, 600);

  const full = play(null, 0, 590, 600);
  assert.equal(full.done, true);
  const ended = W.advance(play(null, 0, 569, 600), { ended: true, dur: 600 }, 0, 600);
  assert.equal(ended.done, false); // 569 + nothing for the jump
});

test("watched time never exceeds the duration", () => {
  let r = play(null, 0, 500, 600);
  r = play(r, 400, 600, 600); // 500 + 200 played, but only 600 exist
  assert.equal(r.watched, 600);
  assert.equal(r.done, true);
});

test("records from before watched time existed keep counting by position", () => {
  const legacy = { pos: 1200, dur: 2400, done: false, updated: 5 };
  assert.equal(W.watchedOf(legacy, 2400), 1200);
  assert.equal(W.watchedOf({ pos: 2400, dur: 2400, done: true }, 2400), 2400);
  const next = W.advance(legacy, { pos: 1201, dur: 2400 }, 0, 6);
  assert.equal(next.watched, 1201);
});

test("the listed duration is used until the player reports one", () => {
  const r = play(null, 0, 580, 0);
  assert.equal(W.advance(r, { pos: 581 }, 600, 9).done, true);
});

test("replaying a finished video and stopping part-way makes it partial again", () => {
  const done = play(null, 0, 600, 600);
  const replay = W.advance(done, { pos: 5, dur: 600 }, 0, 700);
  assert.equal(replay.done, false);
  assert.equal(replay.watched, 0);
});
