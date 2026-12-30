/* =====================================================================================================
   What this file does:
     The daily learning streak (`AQ.streak`): records activity per LOCAL calendar day and computes the
     streak numbers. No DOM code. Saved in localStorage under `aq.activity.v1`:
       { days: { "YYYY-MM-DD": { count, kinds: { watch, notes, ... }, minutes } }, freezes }

   How it fits:
     activity-log.js calls `AQ.streak.record(...)` for every logged session. achievements.js reads
     `stats()` and `MILESTONES` for the badges; dashboard.js reads `stats()` for the "Did you study each
     day?" panel and re-draws from `subscribe()`.

   Start reading at:
     `record()`, then `stats()`. Next: achievements.js.
   ===================================================================================================== */
window.AQ = window.AQ || {};
(function (AQ) {
  "use strict";

  // localStorage keeps the streak across reloads. When storage is blocked (private mode, quota) the
  // streak still works in memory for this tab and stats().storageOk turns false.
  var KEY = "aq.activity.v1";
  var data = { days: {}, freezes: 0 };
  var storageOk = true;
  var listeners = [];

  // ===== 1. local-date helpers =====
  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }
  function keyOf(d) {
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }
  function dateOf(k) {
    var p = k.split("-");
    return new Date(+p[0], p[1] - 1, +p[2]);
  }
  function addDays(d, n) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  }
  function today() {
    var n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate());
  }
  function dayIdx(d) {
    return (d.getDay() + 6) % 7;
  } /* Mon = 0 */
  var KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

  // ===== 2. persistence =====
  function sanitize(raw) {
    var out = { days: {}, freezes: 0 };
    if (!raw || typeof raw !== "object") return out;
    out.freezes = Math.max(0, Math.floor(+raw.freezes || 0));
    var days = raw.days && typeof raw.days === "object" ? raw.days : {};
    Object.keys(days).forEach(function (k) {
      var v = days[k];
      if (!KEY_RE.test(k) || !v) return;
      var c = Math.floor(+v.count || 0);
      if (c < 1) return;
      var kinds = {};
      if (v.kinds && typeof v.kinds === "object")
        Object.keys(v.kinds).forEach(function (n) {
          var x = Math.floor(+v.kinds[n] || 0);
          if (x > 0) kinds[String(n).slice(0, 24)] = x;
        });
      out.days[k] = { count: c, kinds: kinds, minutes: Math.max(0, +v.minutes || 0) };
    });
    return out;
  }
  function load() {
    try {
      var s = AQ.storage.get(KEY);
      if (s) data = sanitize(JSON.parse(s));
    } catch {
      storageOk = false;
    }
  }
  function save() {
    try {
      AQ.storage.set(KEY, JSON.stringify(data));
      storageOk = true;
    } catch {
      storageOk = false;
    }
  }
  function emit(evt) {
    listeners.slice().forEach(function (fn) {
      try {
        fn(evt || {});
      } catch {
        /* isolate listeners */
      }
    });
  }

  // ===== 3. API =====
  /**
   * Logs activity for today (local date) and notifies subscribers.
   * @param {string} kind "watch" | "notes" | "playlist" | ... (cut to 24 characters)
   * @param {number} [amount=1] how many activities to add
   * @param {{minutes?: number}} [opts] study minutes to add to today
   * @returns {{date: string, count: number, kinds: Object<string, number>, minutes: number}} today's entry
   */
  function record(kind, amount, opts) {
    var n = Math.max(1, Math.floor(+amount || 1));
    var k = keyOf(today());
    var d = data.days[k];
    var first = !d;
    if (!d) d = data.days[k] = { count: 0, kinds: {}, minutes: 0 };
    kind = String(kind || "other").slice(0, 24);
    d.count += n;
    d.kinds[kind] = (d.kinds[kind] || 0) + n;
    if (opts && +opts.minutes > 0) d.minutes += +opts.minutes;
    save();
    emit({ type: "record", kind: kind, first: first, date: k });
    return { date: k, count: d.count, kinds: d.kinds, minutes: d.minutes };
  }

  function count(k) {
    var d = data.days[k];
    return d ? d.count : 0;
  }
  function runEnding(d) {
    var n = 0;
    while (count(keyOf(d)) > 0) {
      n++;
      d = addDays(d, -1);
    }
    return n;
  }

  /**
   * Computes the streak numbers from the stored days.
   * @returns {Object} { current, longest, total, activeDays, minutes, today, todayKey, bestDay,
   *   state: "done" | "at-risk" | "idle", hoursLeft, week: [{ date, count, future }], weekTotal,
   *   lastWeekTotal, weekActive, freezes, storageOk }
   */
  function stats() {
    var t = today(),
      tk = keyOf(t);
    var keys = Object.keys(data.days).sort();
    var longest = 0,
      run = 0,
      prev = null,
      total = 0,
      best = null,
      minutes = 0;
    keys.forEach(function (k) {
      var d = dateOf(k),
        c = data.days[k].count;
      run = prev && keyOf(addDays(prev, 1)) === k ? run + 1 : 1;
      if (run > longest) longest = run;
      prev = d;
      total += c;
      minutes += data.days[k].minutes || 0;
      if (!best || c > best.count) best = { date: k, count: c };
    });
    var todayCount = count(tk);
    var current = todayCount > 0 ? runEnding(t) : runEnding(addDays(t, -1));
    var monday = addDays(t, -dayIdx(t));
    var week = [],
      weekTotal = 0,
      lastWeekTotal = 0;
    for (var i = 0; i < 7; i++) {
      var wk = keyOf(addDays(monday, i)),
        c = count(wk);
      week.push({ date: wk, count: c, future: addDays(monday, i) > t });
      weekTotal += c;
      lastWeekTotal += count(keyOf(addDays(monday, i - 7)));
    }
    var midnight = addDays(t, 1).getTime();
    return {
      current: current,
      longest: longest,
      total: total,
      activeDays: keys.length,
      minutes: minutes,
      today: todayCount,
      todayKey: tk,
      bestDay: best,
      state: todayCount > 0 ? "done" : current > 0 ? "at-risk" : "idle" /* at-risk = keep it alive */,
      hoursLeft: Math.max(0, Math.ceil((midnight - Date.now()) / 3600000)),
      week: week,
      weekTotal: weekTotal,
      lastWeekTotal: lastWeekTotal,
      weekActive: week.filter(function (w) {
        return w.count > 0;
      }).length,
      freezes: data.freezes,
      storageOk: storageOk
    };
  }

  /**
   * Returns a deep copy of the day map, so callers cannot change the stored data.
   * @returns {Object<string, {count: number, kinds: Object<string, number>, minutes: number}>} keyed by "YYYY-MM-DD"
   */
  function days() {
    return JSON.parse(JSON.stringify(data.days));
  }

  /**
   * Calls `fn(event)` after every change: { type: "record", kind, first, date } or { type: "sync" }.
   * @param {function(Object): void} fn
   * @returns {function(): void} unsubscribe
   */
  function subscribe(fn) {
    if (typeof fn !== "function") return function () {};
    listeners.push(fn);
    return function () {
      listeners = listeners.filter(function (f) {
        return f !== fn;
      });
    };
  }

  load();
  // another tab changed the streak: reload it so every open tab shows the same numbers
  window.addEventListener("storage", function (e) {
    if (e.key === AQ.storage.key(KEY)) {
      load();
      emit({ type: "sync" });
    }
  });

  // The streak milestones (achievements.js turns them into badges with the same names).
  var MILESTONES = [
    { n: 7, name: "Spark" },
    { n: 30, name: "Blaze" },
    { n: 100, name: "Inferno" },
    { n: 365, name: "Supernova" }
  ];

  AQ.streak = {
    MILESTONES: MILESTONES,
    record: record,
    stats: stats,
    days: days,
    subscribe: subscribe
  };
})(window.AQ);
