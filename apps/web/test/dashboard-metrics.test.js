// Tests for js/features/dashboard/metrics.js: the dashboard's numbers and sentences.
// Run with `npm test` in apps/web (node:test, no browser needed).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../js/features/dashboard/metrics.js");

// Wednesday 30 Dec 2026, 12:00 local time: index 2 in a Monday-first week.
const WED_NOON = new Date(2026, 11, 30, 12, 0);

test("targets: no minutes goal gives a 30 minute day and no weekly goal", () => {
  assert.deepEqual(M.targets([]), { daily: 30, weekly: null, hasWeekly: false });
  assert.deepEqual(M.targets([{ type: "notes", target: 3 }]), { daily: 30, weekly: null, hasWeekly: false });
});

test("targets: a weekly goal sets the daily target, a daily goal sets the weekly one", () => {
  assert.deepEqual(M.targets([{ type: "minutes", period: "week", target: 300 }]), {
    daily: 45,
    weekly: 300,
    hasWeekly: true
  });
  assert.deepEqual(M.targets([{ type: "minutes", period: "day", target: 20 }]), {
    daily: 20,
    weekly: 140,
    hasWeekly: true
  });
});

test("weekCells: past days are done, partial or missed; today and later days are marked", () => {
  const cells = M.weekCells([40, 10, 0, 0, 0, 0, 0], 2, 30);
  assert.deepEqual(
    cells.map((c) => c.state),
    ["done", "partial", "today", "future", "future", "future", "future"]
  );
  assert.equal(cells[2].isToday, true);
  assert.equal(M.cellLabel(cells[0]), "Monday, 40 minutes, target met");
  assert.equal(M.cellLabel(cells[2]), "Wednesday (today), nothing yet");
});

test("weekCells: an empty week shows empty past days, not misses", () => {
  const cells = M.weekCells([0, 0, 0, 0, 0, 0, 0], 2, 30);
  assert.deepEqual(
    cells.slice(0, 3).map((c) => c.state),
    ["none", "none", "today"]
  );
});

test("calendar: Monday-first padding, levels and active days", () => {
  const rows = [
    { date: "2026-12-28", minutes: 0 }, // Monday
    { date: "2026-12-29", minutes: 10 },
    { date: "2026-12-30", minutes: 70 }
  ];
  const cal = M.calendar(rows, 30);
  assert.equal(cal.lead, 0);
  assert.equal(cal.active, 2);
  assert.deepEqual(
    cal.days.map((d) => d.level),
    [0, 1, 4]
  );
  assert.equal(cal.days[2].isToday, true);
  assert.equal(M.calendar([{ date: "2026-12-30", minutes: 0 }], 30).lead, 2);
});

test("sessionStats: longest session and deep-work sessions", () => {
  assert.deepEqual(M.sessionStats([{ minutes: 12 }, { minutes: 25 }, { minutes: 48.4 }]), { longest: 48, deep: 2 });
  assert.deepEqual(M.sessionStats([]), { longest: 0, deep: 0 });
});

test("weekly: forecast, minutes to go and per-day share", () => {
  const w = M.weekly(150, 300, WED_NOON); // 2.5 days elapsed
  assert.equal(w.forecast, 420);
  assert.equal(w.onTrack, true);
  assert.equal(w.toGo, 150);
  assert.equal(w.daysLeft, 5);
  assert.equal(w.perDay, 30);
  const behind = M.weekly(30, 300, WED_NOON);
  assert.equal(behind.onTrack, false);
  assert.equal(M.weekly(320, 300, WED_NOON).reached, true);
});

test("paceToday and focusLine read naturally", () => {
  assert.equal(M.paceToday(150, 20, 300, 45, WED_NOON), 35); // (300 - 130) / 5 = 34 -> 35
  assert.equal(M.paceToday(0, 0, null, 30, WED_NOON), 30);
  assert.equal(
    M.focusLine({ todayMinutes: 0, weekMinutes: 0, pace: 30, hasWeekly: false }),
    "Watch one lecture today to start tracking your study time."
  );
  assert.equal(
    M.focusLine({ todayMinutes: 10, weekMinutes: 100, pace: 35, hasWeekly: true }),
    "About 25 more min today keeps your weekly goal on track."
  );
  assert.match(M.focusLine({ todayMinutes: 40, weekMinutes: 100, pace: 35, hasWeekly: true }), /reached/);
});

test("trend: percentage change against the week before", () => {
  const rows = (prev, last) => [...Array(7).fill(prev), ...Array(7).fill(last)].map((m) => ({ minutes: m }));
  assert.equal(M.trend(rows(10, 15)).change, 50);
  assert.match(M.trend(rows(10, 15)).sentence, /50% more/);
  assert.match(M.trend(rows(20, 10)).sentence, /50% less/);
  assert.equal(M.trend(rows(0, 10)).change, null);
  assert.match(M.trend(rows(0, 0)).sentence, /No study time/);
});

test("bestTime: usual hour and best weekday", () => {
  const hours = Array(24).fill(0);
  hours[21] = 90;
  hours[9] = 30;
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  heat[1][21] = 50;
  const b = M.bestTime(hours, heat);
  assert.equal(b.peakHour, 21);
  assert.equal(b.bestDay, "Tuesday");
  assert.equal(b.sentence, "Most often around 9 pm. Your best day is Tuesday.");
  assert.equal(
    M.bestTime(
      Array(24).fill(0),
      heat.map((r) => r.map(() => 0))
    ).peakHour,
    -1
  );
});

test("badges: earned from the best run, progress from the current run", () => {
  const defs = [
    { id: "spark", name: "Spark", number: 7, criteria: "" },
    { id: "blaze", name: "Blaze", number: 30, criteria: "" }
  ];
  const b = M.badges(defs, { current: 9, longest: 9 });
  assert.equal(b.earned, 1);
  assert.equal(b.next.id, "blaze");
  assert.equal(b.next.pct, 30);
  assert.equal(b.next.hint, "study 30 days in a row (21 days to go)");
});

test("formatting helpers", () => {
  assert.equal(M.fmtMinutes(45), "45 min");
  assert.equal(M.fmtMinutes(60), "1 h");
  assert.equal(M.fmtMinutes(72), "1 h 12 min");
  assert.equal(M.hourName(0), "midnight");
  assert.equal(M.hourName(12), "noon");
  assert.equal(M.hourName(15), "3 pm");
  assert.equal(M.greeting(8), "Good morning");
  assert.equal(M.greeting(20), "Good evening");
});
