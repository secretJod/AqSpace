/* =====================================================================================================
   watch-time.js - how much of a video was really watched (AQ.watchTime)

   What this file does:
     Pure functions, no I/O. A watch record keeps two different things:
       pos       where playback stopped last, used for "Resume · 12:34"
       watched   seconds actually played, used for the progress bars, course completion and goals
     The player reports the playback position about once a second. Each report adds the time played since
     the previous one to `watched`, but only when the step looks like normal playback (forward and at most
     MAX_STEP seconds). Jumping ahead, for example by clicking a citation at 2:14:18 in a 4-hour course,
     moves `pos` and adds nothing. Overlapping replays add up, and `watched` never exceeds the duration.

     Records saved before `watched` existed have none; for them the old rule still applies (a finished
     video counts fully, any other by its position), so existing progress does not change.

   How it fits:
     Loaded by boot.js before store.js, which is its only caller. It also runs under Node (module.exports),
     so test/watch-time.test.js can check it with `npm test`.

   Start reading at:
     `advance()`.
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var DONE_AT = 0.95; // a video counts as finished once 95% of it was watched
  // Largest step between two reports that still counts as playback: one-second reports at up to 2x speed,
  // with room for a few missed reports. Anything longer is a seek.
  var MAX_STEP = 15;

  function num(x) {
    x = +x;
    return isFinite(x) && x > 0 ? x : 0;
  }

  /**
   * Seconds of a record that count as watched.
   * @param {{pos: number, done: boolean, watched?: number}} r A watch record.
   * @param {number} dur Duration in seconds (0 when unknown).
   * @returns {number}
   */
  function watchedOf(r, dur) {
    if (!r) return 0;
    var w = r.watched == null ? (r.done ? dur || r.pos : r.pos) : num(r.watched);
    return dur ? Math.min(w, dur) : w;
  }

  /**
   * The record after one report from the player.
   * @param {{pos: number, dur: number, done: boolean, watched?: number, updated: number}|null} r The record so
   *   far, or null for a video never played.
   * @param {{pos?: number, dur?: number, done?: boolean, ended?: boolean}} patch What the player reported.
   * @param {number} listedDur Duration from the playlist, used while the player has not reported one.
   * @param {number} now Time in milliseconds.
   * @returns {{pos: number, dur: number, done: boolean, watched: number, updated: number}} A new record.
   */
  function advance(r, patch, listedDur, now) {
    r = r || { pos: 0, dur: 0, done: false, updated: 0 };
    var next = { pos: num(r.pos), dur: num(r.dur), done: !!r.done, watched: 0, updated: now };
    if (patch.dur != null && num(patch.dur) > 0) next.dur = num(patch.dur);
    var dur = next.dur || num(listedDur);
    var watched = watchedOf(r, dur);
    var target = patch.ended && dur ? dur : patch.pos != null ? num(patch.pos) : next.pos;
    if (dur && target > dur) target = dur;
    var step = target - next.pos;
    if (step > 0 && step <= MAX_STEP) watched += step;
    next.pos = target;

    if (next.done && step < 0 && next.pos >= 1 && dur && next.pos < DONE_AT * dur) {
      // going back into a finished video (Replay) and stopping part-way: it becomes "Resume" again and
      // counts from here
      next.done = false;
      watched = 0;
    }
    if (dur && watched > dur) watched = dur;
    if (patch.done || (dur && watched >= DONE_AT * dur && watched > 0)) next.done = true;
    next.watched = watched;
    return next;
  }

  var api = { DONE_AT: DONE_AT, MAX_STEP: MAX_STEP, advance: advance, watchedOf: watchedOf };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.watchTime = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
