/* =====================================================================================================
   eta.js - words for an estimated finish date (AQ.eta)

   What this file does:
     Turns "N days from today at your current pace" into the short label shown on a dashboard chip and the
     longer sentence used in its tooltip, from ONE calculation so the two can never disagree. Very long
     estimates are not shown as a date: a date years away reads like next month when the year is left out.
     Pure: no storage, no DOM, so node:test checks it (test/eta.test.js).

   How it fits:
     Loaded by boot.js before the dashboard files. dashboard.js uses `describe()` for the finish
     estimate of each course in the "How far along are your courses?" panel (the `long` sentence).

   Public API:
     AQ.eta.LONG_DAYS                 -> 365 (from here on the estimate is "over a year")
     AQ.eta.describe(days, now?)      -> { days, date, short, long } | null
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";
  var DAY = 86400000;
  var LONG_DAYS = 365;

  function dateLabel(d, withYear) {
    var opts = { month: "short", day: "numeric" };
    if (withYear) opts.year = "numeric";
    try {
      return d.toLocaleDateString(undefined, opts);
    } catch {
      return d.toDateString();
    }
  }

  /**
   * Describes a finish estimate.
   * @param {number} days Whole days from today (rounded up by the caller).
   * @param {Date} [now] Today, for tests.
   * @returns {{days:number, date:Date|null, short:string, long:string}|null} null for a bad value.
   */
  function describe(days, now) {
    var n = Math.ceil(Number(days));
    if (!isFinite(n) || n < 0) return null;
    now = now || new Date();
    var start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (n >= LONG_DAYS) {
      var years = Math.round(n / LONG_DAYS);
      return {
        days: n,
        date: null,
        short: "Over a year",
        long: "at this pace, over a year (about " + years + (years === 1 ? " year" : " years") + ")"
      };
    }
    var date = new Date(start.getTime() + n * DAY);
    var label = n === 0 ? "Today" : dateLabel(date, date.getFullYear() !== start.getFullYear());
    var when = n === 0 ? "today" : n === 1 ? "tomorrow" : "in about " + n + " days";
    return { days: n, date: date, short: label, long: when + " (" + label + ") at your current pace" };
  }

  var api = { LONG_DAYS: LONG_DAYS, describe: describe };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.eta = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
