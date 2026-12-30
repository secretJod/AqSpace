/* =====================================================================================================
   metrics.js - the dashboard's numbers and sentences, worked out from plain data (AQ.dashMetrics)

   What this file does:
     Turns minutes per day, sessions, goals and streak numbers into what the dashboard panels show: the
     daily and weekly targets, this week's day boxes, the 30-day calendar, the weekly forecast, the trend
     against the week before, the usual study hour and the badge list. Every function is pure: no
     storage, no DOM, and "now" is always passed in, so test/dashboard-metrics.test.js checks them.

   How it fits:
     Loaded by core/boot.js before dashboard.js, which reads the stores (AQ.activity, AQ.streak,
     AQ.goals, AQ.store, AQ.achievements) and hands the raw values to these functions.

   Public API (all on AQ.dashMetrics, or module.exports under Node):
     targets(goals)                         -> { daily, weekly, hasWeekly }
     weekCells(weekMinutes, todayIndex, target) -> [{ label, long, minutes, state, isToday }]
     cellLabel(cell)                        -> "Tuesday, 65 minutes, target met"
     calendar(rows, target, now)            -> { lead, days: [{ date, day, minutes, level, isToday }], active }
     sessionStats(sessions)                 -> { longest, deep }
     weekly(weekMinutes, goal, now)         -> { toGo, perDay, forecast, onTrack, reached, started }
     paceToday(weekMinutes, todayMinutes, goal, dailyTarget, now) -> minutes to study today
     focusLine(...)                         -> the one sentence under the greeting
     trend(rows)                            -> { last7, prev7, change, sentence }
     bestTime(byHour, heat)                 -> { peakHour, bestDay, sentence }
     badges(defs, stats)                    -> { list, earned, next }
     fmtMinutes(min), hourName(h), greeting(hour), todayIndex(now)
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var DEFAULT_DAILY = 30; // minutes a day when the learner has set no minutes goal
  var DEEP_WORK_MIN = 25; // a session this long, or longer, counts as deep work
  var LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  var SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  function sum(list) {
    var s = 0;
    for (var i = 0; i < list.length; i++) s += +list[i] || 0;
    return s;
  }
  function plural(n, word) {
    return n + " " + word + (n === 1 ? "" : "s");
  }
  function roundTo5(n) {
    return Math.max(5, Math.round(n / 5) * 5);
  }

  /**
   * Monday-first index of a date: Monday = 0 ... Sunday = 6 (the activity log and goals use this week).
   * @param {Date} now
   * @returns {number}
   */
  function todayIndex(now) {
    return (now.getDay() + 6) % 7;
  }

  /**
   * "45 min", "1 h", "1 h 12 min".
   * @param {number} min
   * @returns {string}
   */
  function fmtMinutes(min) {
    var m = Math.round(+min || 0);
    if (m < 60) return m + " min";
    var h = Math.floor(m / 60);
    return m % 60 ? h + " h " + (m % 60) + " min" : h + " h";
  }

  /**
   * An hour of the day in words: "midnight", "9 am", "noon", "6 pm".
   * @param {number} h 0-23
   * @returns {string}
   */
  function hourName(h) {
    if (h === 0) return "midnight";
    if (h === 12) return "noon";
    return h < 12 ? h + " am" : h - 12 + " pm";
  }

  /**
   * "Good morning" before noon, "Good afternoon" before 18:00, then "Good evening".
   * @param {number} hour 0-23
   * @returns {string}
   */
  function greeting(hour) {
    return hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  }

  /**
   * The daily and weekly minute targets from the learner's "minutes" goals. A per-day goal sets the daily
   * target (and x 7 the weekly one); a per-week goal sets the weekly target (and / 7 the daily one).
   * Without either, the daily target is 30 minutes and there is no weekly goal.
   * @param {Array<{type: string, period?: string, target: number}>} goals
   * @returns {{daily: number, weekly: number|null, hasWeekly: boolean}}
   */
  function targets(goals) {
    var day = 0,
      week = 0;
    (goals || []).forEach(function (g) {
      if (!g || g.type !== "minutes") return;
      if (g.period === "day") day = Math.max(day, +g.target || 0);
      else week = Math.max(week, +g.target || 0);
    });
    var weekly = week || (day ? day * 7 : 0);
    var daily = day || (week ? roundTo5(week / 7) : DEFAULT_DAILY);
    return { daily: daily, weekly: weekly || null, hasWeekly: !!weekly };
  }

  /**
   * The state of one past day: "done" (target met), "partial" (some study) or "missed".
   * @param {number} minutes
   * @param {number} target
   * @returns {string}
   */
  function dayState(minutes, target) {
    return minutes >= target ? "done" : minutes > 0 ? "partial" : "missed";
  }

  /**
   * This week's seven day boxes, Monday first. Today shows "today" until something is logged; later days
   * are "future". A week with nothing logged at all shows empty past days ("none"), not a row of misses.
   * @param {number[]} weekMinutes 7 numbers, Monday first
   * @param {number} tIdx today's index (0 = Monday)
   * @param {number} target daily target in minutes
   * @returns {Array<{label: string, long: string, minutes: number, state: string, isToday: boolean}>}
   */
  function weekCells(weekMinutes, tIdx, target) {
    var fresh = sum(weekMinutes) === 0;
    return LONG.map(function (long, i) {
      var minutes = Math.round(+weekMinutes[i] || 0);
      var state =
        i > tIdx ? "future" : i === tIdx && minutes === 0 ? "today" : fresh ? "none" : dayState(minutes, target);
      return { label: SHORT[i], long: long, minutes: minutes, state: state, isToday: i === tIdx };
    });
  }

  /**
   * Screen-reader text for one day box, e.g. "Tuesday (today), 65 minutes, target met".
   * @param {{long: string, minutes: number, state: string, isToday: boolean}} c
   * @returns {string}
   */
  function cellLabel(c) {
    var what = {
      done: "target met",
      partial: "some study",
      missed: "missed",
      today: "nothing yet",
      future: "upcoming",
      none: "no activity yet"
    }[c.state];
    var mins =
      c.state === "future" || c.state === "none" || c.state === "today" ? "" : plural(c.minutes, "minute") + ", ";
    return c.long + (c.isToday ? " (today)" : "") + ", " + mins + what;
  }

  /**
   * How dark a calendar square is: 0 no study, 1 under half the target, 2 under the target,
   * 3 under twice the target, 4 twice the target or more.
   * @param {number} m minutes
   * @param {number} target
   * @returns {number} 0-4
   */
  function level(m, target) {
    if (!(m > 0)) return 0;
    return m < target / 2 ? 1 : m < target ? 2 : m < target * 2 ? 3 : 4;
  }

  /**
   * The last days as a Monday-first calendar.
   * @param {Array<{date: string, minutes: number}>} rows oldest first, the last row is today ("YYYY-MM-DD")
   * @param {number} target daily target in minutes
   * @returns {{lead: number, days: Array<{date: string, day: number, weekday: string, minutes: number,
   *   level: number, isToday: boolean}>, active: number}} `lead` = empty squares before the first day
   */
  function calendar(rows, target) {
    var days = rows.map(function (r, i) {
      var p = String(r.date).split("-");
      var d = new Date(+p[0], p[1] - 1, +p[2]);
      var m = Math.round(+r.minutes || 0);
      return {
        date: r.date,
        day: d.getDate(),
        weekday: LONG[todayIndex(d)],
        minutes: m,
        level: level(m, target),
        isToday: i === rows.length - 1
      };
    });
    var first = rows.length ? String(rows[0].date).split("-") : null;
    var lead = first ? todayIndex(new Date(+first[0], first[1] - 1, +first[2])) : 0;
    var active = days.filter(function (d) {
      return d.minutes > 0;
    }).length;
    return { lead: lead, days: days, active: active };
  }

  /**
   * The longest session and the number of deep-work sessions (25 minutes or longer).
   * @param {Array<{minutes: number}>} sessions
   * @returns {{longest: number, deep: number}}
   */
  function sessionStats(sessions) {
    var longest = 0,
      deep = 0;
    (sessions || []).forEach(function (s) {
      var m = +s.minutes || 0;
      if (m > longest) longest = m;
      if (m >= DEEP_WORK_MIN) deep++;
    });
    return { longest: Math.round(longest), deep: deep };
  }

  /**
   * Where the week stands against the weekly goal. The forecast is minutes so far divided by the part of
   * the week that has passed (Monday 00:00 to now), times seven. "On track" uses the goals list's rule.
   * @param {number} weekMinutes minutes since Monday
   * @param {number} goal weekly goal in minutes (> 0)
   * @param {Date} now
   * @returns {{toGo: number, perDay: number, forecast: number, onTrack: boolean, reached: boolean,
   *   started: boolean, daysLeft: number}}
   */
  function weekly(weekMinutes, goal, now) {
    var t = todayIndex(now);
    var elapsed = t + (now.getHours() + now.getMinutes() / 60) / 24;
    var week = Math.round(+weekMinutes || 0);
    var forecast = Math.round((week / Math.max(0.5, elapsed)) * 7);
    var toGo = Math.max(0, goal - week);
    var daysLeft = 7 - t; // today included
    return {
      toGo: toGo,
      perDay: Math.ceil(toGo / daysLeft),
      forecast: forecast,
      // Same rule as the goals list (goals.js): on track unless more than 10 points behind the share of
      // the week that has passed, so both always say the same thing.
      onTrack: toGo === 0 || (100 * week) / goal >= (100 * elapsed) / 7 - 10,
      reached: toGo === 0,
      started: week > 0,
      daysLeft: daysLeft
    };
  }

  /**
   * Minutes to study today. With a weekly goal: what is left of it at the start of today, shared over the
   * days left (today included), rounded up to 5. Without one: the daily target.
   * @param {number} weekMinutes minutes since Monday, today included
   * @param {number} todayMinutes
   * @param {number|null} goal weekly goal
   * @param {number} daily daily target
   * @param {Date} now
   * @returns {number}
   */
  function paceToday(weekMinutes, todayMinutes, goal, daily, now) {
    if (!goal) return daily;
    var before = Math.max(0, weekMinutes - todayMinutes);
    var left = Math.max(0, goal - before);
    var need = Math.ceil(left / (7 - todayIndex(now)) / 5) * 5;
    return need;
  }

  /**
   * The one plain sentence under the greeting.
   * @param {{todayMinutes: number, weekMinutes: number, pace: number, hasWeekly: boolean}} x
   * @returns {string}
   */
  function focusLine(x) {
    if (!x.weekMinutes && !x.todayMinutes) return "Watch one lecture today to start tracking your study time.";
    if (x.pace <= 0 || x.todayMinutes >= x.pace) return "You have reached today's target. Anything more is a bonus.";
    return x.hasWeekly
      ? "About " + (x.pace - x.todayMinutes) + " more min today keeps your weekly goal on track."
      : "About " + (x.pace - x.todayMinutes) + " more min today reaches your daily target.";
  }

  /**
   * The last 7 days against the 7 before them.
   * @param {Array<{minutes: number}>} rows the last 14 days, oldest first
   * @returns {{last7: number, prev7: number, change: number|null, sentence: string}}
   */
  function trend(rows) {
    var mins = rows.map(function (r) {
      return +r.minutes || 0;
    });
    var last7 = Math.round(sum(mins.slice(-7))),
      prev7 = Math.round(sum(mins.slice(-14, -7)));
    var change = prev7 > 0 ? Math.round(((last7 - prev7) / prev7) * 100) : null;
    var sentence;
    if (!last7 && !prev7) sentence = "No study time recorded yet. Each day you study adds a bar here.";
    else if (change === null)
      sentence = "You studied " + fmtMinutes(last7) + " in the last 7 days, and nothing the week before.";
    else if (!last7) sentence = "Nothing in the last 7 days. The week before you studied " + fmtMinutes(prev7) + ".";
    else if (change > 0) sentence = "You studied " + change + "% more in the last 7 days than the week before.";
    else if (change < 0) sentence = "You studied " + -change + "% less in the last 7 days than the week before.";
    else sentence = "You studied about the same as the week before.";
    return { last7: last7, prev7: prev7, change: change, sentence: sentence };
  }

  /**
   * The usual study hour and the best weekday.
   * @param {number[]} byHour 24 numbers (minutes per hour of day)
   * @param {number[][]} heat 7 rows (Monday first) of 24 numbers
   * @returns {{peakHour: number, bestDay: string|null, sentence: string}} peakHour -1 without data
   */
  function bestTime(byHour, heat) {
    var peak = -1;
    (byHour || []).forEach(function (v, i) {
      if (v > 0 && (peak < 0 || v > byHour[peak])) peak = i;
    });
    var best = -1,
      bestSum = 0;
    (heat || []).forEach(function (row, i) {
      var s = sum(row);
      if (s > bestSum) {
        bestSum = s;
        best = i;
      }
    });
    var bestDay = best >= 0 ? LONG[best] : null;
    var sentence =
      peak < 0
        ? "Study a few times and your usual hours will show here."
        : "Most often around " + hourName(peak) + "." + (bestDay ? " Your best day is " + bestDay + "." : "");
    return { peakHour: peak, bestDay: bestDay, sentence: sentence };
  }

  /**
   * The badges with their progress. A streak badge is earned once the best run reaches its number of days;
   * a locked one shows how far the current run is towards it.
   * @param {Array<{id: string, name: string, number: number, criteria: string}>} defs
   * @param {{current: number, longest: number}} stats
   * @returns {{list: Array<{id: string, name: string, criteria: string, number: number, earned: boolean,
   *   pct: number, hint: string}>, earned: number, next: object|null}}
   */
  function badges(defs, stats) {
    var cur = (stats && stats.current) || 0,
      best = (stats && stats.longest) || 0;
    var list = (defs || []).map(function (d) {
      var earned = best >= d.number;
      var pct = earned ? 100 : Math.min(99, Math.floor((100 * cur) / d.number));
      var left = d.number - cur;
      return {
        id: d.id,
        name: d.name,
        criteria: d.criteria,
        number: d.number,
        earned: earned,
        pct: pct,
        hint: "study " + d.number + " days in a row (" + plural(left, "day") + " to go)"
      };
    });
    var locked = list.filter(function (b) {
      return !b.earned;
    });
    return { list: list, earned: list.length - locked.length, next: locked[0] || null };
  }

  var api = {
    DEFAULT_DAILY: DEFAULT_DAILY,
    DEEP_WORK_MIN: DEEP_WORK_MIN,
    todayIndex: todayIndex,
    fmtMinutes: fmtMinutes,
    hourName: hourName,
    greeting: greeting,
    targets: targets,
    dayState: dayState,
    weekCells: weekCells,
    cellLabel: cellLabel,
    level: level,
    calendar: calendar,
    sessionStats: sessionStats,
    weekly: weekly,
    paceToday: paceToday,
    focusLine: focusLine,
    trend: trend,
    bestTime: bestTime,
    badges: badges
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.dashMetrics = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
