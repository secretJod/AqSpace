/* =====================================================================================================
   dashboard.js - the dashboard screen (AQ.dashboardView) and the "Coming soon" screen (AQ.comingSoonView)

   What this file does:
     Draws the dashboard as a grid of Noir panels. Each panel answers one plain question ("Did you study
     each day?", "Are you on track this week?") with a sentence, one main number and a "?" that explains
     it, and each number appears on the page only once:
       header      greeting, live clock and date, one focus line for today
       continue    the last lecture in progress, with "Resume at m:ss" (opens the player)
       weekly      the weekly goal as a ring, status and forecast; the goals editor (goals.js) behind a toggle
       streak      days in a row, best run, this week's day boxes, the last 30 days behind a toggle
       today       minutes against today's target, sessions, longest session, deep-work sessions
       badges      the streak badges (achievements.js) with the next one to unlock
       trend       minutes per day for 14 or 7 days, against the week before
       best time   the usual study hour and best weekday, on a 24-hour strip
       playlists   a short summary of the courses, linking to the Playlists page
       notes       the latest notes made, linking to each notes page
       assistant   a way into the AI tab
       reminders   the sticky notes (sticky-board.js)

   How it fits:
     app.js mounts `AQ.dashboardView` for #/dashboard. The numbers come from AQ.activity (activity-log.js),
     AQ.streak (streak.js), AQ.goals (goals.js), AQ.store, AQ.notesJobs and AQ.achievements, and the
     calculations live in metrics.js (AQ.dashMetrics, tested without a browser). Every source is read
     through `safe()`, so a missing one shows an empty state instead of breaking the page. Text only ever
     goes in with textContent. Styles: css/dashboard.css on top of the n- components in css/noir.css.

   Start reading at:
     `mount()` at the bottom, then `snapshot()` (section 2) and one panel builder in section 4. Each
     builder returns { node, render(snap) }; render() redraws the panel's body from a fresh snapshot.
   ===================================================================================================== */
(function () {
  "use strict";
  var el = AQ.util.el;
  var M = AQ.dashMetrics;
  var SVG_NS = "http://www.w3.org/2000/svg";
  var DAY = 86400000;

  // ===== 1. small helpers =====
  function safe(fn, fallback) {
    try {
      var r = fn();
      return r == null ? fallback : r;
    } catch {
      return fallback;
    }
  }
  function svg(tag, attrs) {
    var n = document.createElementNS(SVG_NS, tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }
  function dayKey(d) {
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }
  function startOfDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
  function plural(n, word) {
    return n + " " + word + (n === 1 ? "" : "s");
  }
  function link(text, href, cls) {
    var a = el("a", cls || null, text);
    a.href = href;
    return a;
  }
  function clock(sec) {
    return AQ.store.clock(sec);
  }

  // ===== 2. the data: one plain snapshot per redraw =====
  function zeros(n) {
    var z = [];
    for (var i = 0; i < n; i++) z.push(0);
    return z;
  }
  // Minutes per day for the last `n` days, oldest first: the activity log, else the streak's day records.
  function dayRows(n) {
    var rows = safe(function () {
      return AQ.activity.minutesByDay(n);
    }, null);
    if (Array.isArray(rows)) return rows;
    var recs = safe(function () {
      return AQ.streak.days();
    }, {});
    var out = [],
      t = startOfDay(new Date());
    for (var i = n - 1; i >= 0; i--) {
      var k = dayKey(new Date(t.getFullYear(), t.getMonth(), t.getDate() - i));
      out.push({ date: k, minutes: recs[k] ? +recs[k].minutes || 0 : 0 });
    }
    return out;
  }
  // Videos with a watch record, newest first, unfinished ones before finished ones.
  function inProgress() {
    var S = AQ.store,
      out = [];
    S.all().forEach(function (p) {
      p.videos.forEach(function (v, i) {
        var w = S.watchInfo(v.id, AQ.util.parseDuration(v.duration));
        if (w.updated && w.pos >= 1) out.push({ playlist: p, video: v, index: i, info: w });
      });
    });
    out.sort(function (a, b) {
      if ((a.info.state === "partial") !== (b.info.state === "partial")) return a.info.state === "partial" ? -1 : 1;
      return b.info.updated - a.info.updated;
    });
    return out;
  }
  // Lectures finished since `from` (a video's last update counts as the moment it was finished).
  function finishedSince(from) {
    var S = AQ.store,
      seen = {},
      n = 0;
    S.all().forEach(function (p) {
      p.videos.forEach(function (v) {
        if (seen[v.id]) return;
        seen[v.id] = 1;
        var w = S.watchInfo(v.id);
        if (w.done && w.updated >= from) n++;
      });
    });
    return n;
  }
  // The newest notes, one per video, that still belong to a playlist.
  function recentNotes(sessions, n) {
    var seen = {},
      out = [];
    sessions.forEach(function (s) {
      if (out.length >= n || s.kind !== "notes" || !s.videoId || seen[s.videoId]) return;
      var p = s.playlistId && AQ.store.get(s.playlistId);
      if (!p) return;
      seen[s.videoId] = 1;
      var i = AQ.store.indexOfVideo(p, s.videoId);
      out.push({
        playlist: p,
        videoId: s.videoId,
        title: i >= 0 ? p.videos[i].title : s.title || "Lecture",
        start: s.start
      });
    });
    return out;
  }

  /**
   * Reads every source once and works out what the panels show.
   * @returns {object} a plain record; see the panel builders for the fields each one uses
   */
  function snapshot() {
    var now = new Date(),
      t0 = startOfDay(now).getTime(),
      tIdx = M.todayIndex(now),
      monday = t0 - tIdx * DAY;
    var rows30 = dayRows(30);
    var totals = safe(function () {
      return AQ.activity.totals();
    }, null) || { today: 0, week: 0, lastWeek: 0 };
    var sessions = safe(function () {
      return AQ.activity.recent(5000);
    }, []).filter(function (s) {
      return s && s.kind !== "playlist"; // "playlist" entries are bookkeeping with no study time
    });
    var since = function (ms) {
      return sessions.filter(function (s) {
        return new Date(s.start).getTime() >= ms;
      });
    };
    var goals = safe(function () {
      return AQ.goals.list();
    }, []);
    var T = M.targets(goals);
    var weekMinutes = zeros(7);
    for (var i = 0; i <= tIdx; i++) weekMinutes[i] = +rows30[rows30.length - 1 - (tIdx - i)].minutes || 0;
    var streak = safe(function () {
      return AQ.streak.stats();
    }, null) || { current: 0, longest: 0 };
    var badgeDefs = safe(function () {
      return AQ.achievements.list();
    }, []).filter(function (d) {
      return d.number > 0;
    });
    var playlists = safe(function () {
      return AQ.store.all();
    }, []);
    return {
      now: now,
      tIdx: tIdx,
      targets: T,
      todayMinutes: Math.round(totals.today),
      weekMinutes: Math.round(totals.week),
      lastWeekMinutes: Math.round(totals.lastWeek),
      week: weekMinutes,
      rows30: rows30,
      todaySessions: since(t0).length,
      stats30: M.sessionStats(since(t0 - 29 * DAY)),
      byHour: safe(function () {
        return AQ.activity.minutesByHour();
      }, zeros(24)),
      heat: safe(function () {
        return AQ.activity.weekdayHeat();
      }, []),
      streak: streak,
      badges: M.badges(badgeDefs, streak),
      goalsCount: goals.length,
      finishedWeek: safe(function () {
        return finishedSince(monday);
      }, 0),
      notesWeek: since(monday).filter(function (s) {
        return s.kind === "notes";
      }).length,
      progress: safe(inProgress, []),
      playlists: playlists,
      notes: safe(function () {
        return recentNotes(sessions, 5);
      }, []),
      notesReady: safe(function () {
        return AQ.notesJobs.readyIds().length;
      }, 0),
      sessions: sessions
    };
  }

  // ===== 3. shared pieces =====
  var uidN = 0;
  function uid(prefix) {
    uidN += 1;
    return prefix + "-" + uidN;
  }

  /** A "?" that explains a figure in plain words, on hover and on keyboard focus. */
  function help(text) {
    var id = uid("dash-help");
    var wrap = el("span", "n-help");
    var btn = el("button", "n-help__btn", "?");
    btn.type = "button";
    btn.setAttribute("aria-label", "What does this show?");
    btn.setAttribute("aria-describedby", id);
    var tip = el("span", "n-help__tip", text);
    tip.id = id;
    tip.setAttribute("role", "tooltip");
    wrap.appendChild(btn);
    wrap.appendChild(tip);
    return wrap;
  }

  /**
   * A panel: <section class="n-panel n-hue-*"> with an eyebrow, a title (the plain question), a help tip
   * and optional tools on the right. Returns { node, title, body, tools } where body is redrawn by render().
   */
  function panel(opts) {
    var s = el("section", "n-panel n-hue-" + opts.hue + " dash-panel dash-" + opts.id + " n-span-" + opts.span);
    s.id = "dash-" + opts.id;
    var head = el("header", "n-panel__head");
    var left = el("div");
    left.appendChild(el("p", "n-eyebrow", opts.eyebrow));
    var h = el("h2", "n-panel__title");
    h.id = s.id + "-title";
    var title = el("span", null, opts.title || "");
    h.appendChild(title);
    if (opts.help) h.appendChild(help(opts.help));
    left.appendChild(h);
    head.appendChild(left);
    var tools = el("div", "n-panel__tools");
    head.appendChild(tools);
    s.appendChild(head);
    s.setAttribute("aria-labelledby", h.id);
    var body = el("div", "dash-panel__body");
    s.appendChild(body);
    return { node: s, title: title, body: body, tools: tools };
  }

  /** A fine progress rule. The fill grows with a transform (scaleX), from zero on first draw. */
  function meter(value, max, label) {
    var frac = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
    var m = el("div", "n-meter");
    m.setAttribute("role", "progressbar");
    m.setAttribute("aria-label", label);
    m.setAttribute("aria-valuemin", "0");
    m.setAttribute("aria-valuemax", String(Math.round(max)));
    m.setAttribute("aria-valuenow", String(Math.round(Math.min(value, max))));
    var f = el("span", "n-meter__fill");
    f.style.transform = "scaleX(0)";
    m.appendChild(f);
    requestAnimationFrame(function () {
      f.style.transform = "scaleX(" + frac + ")";
    });
    return m;
  }

  /** A ring (weekly goal). Decorative: the figure beside it carries the numbers in words. */
  function ring(frac) {
    var R = 52,
      C = 2 * Math.PI * R;
    var s = svg("svg", { viewBox: "0 0 120 120", class: "n-ring", "aria-hidden": "true", focusable: "false" });
    s.appendChild(svg("circle", { cx: "60", cy: "60", r: String(R), class: "n-ring__track" }));
    var fill = svg("circle", {
      cx: "60",
      cy: "60",
      r: String(R),
      class: "n-ring__fill",
      transform: "rotate(-90 60 60)",
      "stroke-dasharray": C.toFixed(1),
      "stroke-dashoffset": C.toFixed(1)
    });
    s.appendChild(fill);
    requestAnimationFrame(function () {
      fill.setAttribute("stroke-dashoffset", (C * (1 - Math.max(0, Math.min(1, frac)))).toFixed(1));
    });
    return s;
  }

  /** A big number with its unit: "12 days in a row". */
  function big(num, unit, side) {
    var wrap = el("div", "n-big");
    var fig = el("p", "n-big__fig");
    fig.appendChild(el("span", "n-big__num", String(num)));
    fig.appendChild(el("span", "n-big__unit", unit));
    wrap.appendChild(fig);
    if (side) wrap.appendChild(el("p", "n-big__side", side));
    return wrap;
  }

  /** A definition list of plain rows: [[label, value, note?], ...]. */
  function rows(list) {
    var dl = el("dl", "dash-rows");
    list.forEach(function (r) {
      var d = el("div");
      var dt = el("dt", null, r[0]);
      if (r[2]) dt.appendChild(el("span", "dash-rows__note", r[2]));
      d.appendChild(dt);
      d.appendChild(el("dd", "n-num", r[1]));
      dl.appendChild(d);
    });
    return dl;
  }

  /** A button styled as a Noir button. */
  function nbtn(text, variant, onClick) {
    var b = el("button", "n-btn n-btn--md n-btn--" + variant, text);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }
  function nlink(text, href, variant) {
    return link(text, href, "n-btn n-btn--md n-btn--" + variant);
  }

  /** An on/off switch with its visible label. */
  function toggle(label, checked, onChange) {
    var wrap = el("label", "dash-switch");
    var input = el("input", "n-switch");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.checked = checked;
    input.addEventListener("change", function () {
      onChange(input.checked);
    });
    wrap.appendChild(input);
    wrap.appendChild(el("span", null, label));
    return wrap;
  }

  /** A show / hide control for a region below it (keyboard: Enter and Space, as a button). */
  function disclosure(showText, hideText, region, isOpen, onToggle) {
    var id = region.id || (region.id = uid("dash-region"));
    var b = el("button", "dash-expand");
    b.type = "button";
    b.setAttribute("aria-controls", id);
    var label = el("span");
    b.appendChild(label);
    var chev = svg("svg", { viewBox: "0 0 10 10", width: "10", height: "10", "aria-hidden": "true" });
    chev.appendChild(
      svg("path", { d: "M1.5 3.5 5 7l3.5-3.5", fill: "none", stroke: "currentColor", "stroke-width": "1.4" })
    );
    b.appendChild(chev);
    function set(open) {
      b.setAttribute("aria-expanded", String(open));
      label.textContent = open ? hideText : showText;
      region.hidden = !open;
    }
    set(isOpen);
    b.addEventListener("click", function () {
      var open = b.getAttribute("aria-expanded") !== "true";
      set(open);
      if (onToggle) onToggle(open);
    });
    return b;
  }

  // ===== 4. the panels =====

  // --- 4a. header: greeting, focus line and a live clock --------------------------------------------------
  // The clock ticks on its own every second and only changes its own text, never the rest of the page.
  function buildHeader() {
    var head = el("header", "dash-head");
    var hello = el("div", "dash-head__hello");
    var h1 = el("h1", "dash-head__title");
    var focus = el("p", "dash-head__focus");
    hello.appendChild(h1);
    hello.appendChild(focus);
    head.appendChild(hello);

    var clk = el("div", "dash-clock");
    var time = el("time", "dash-clock__time n-num");
    var date = el("p", "dash-clock__date");
    clk.appendChild(time);
    clk.appendChild(date);
    head.appendChild(clk);

    function firstName() {
      var n = safe(function () {
        return AQ.boot.status.user.name;
      }, "");
      return String(n).trim().split(/\s+/)[0] || "";
    }
    function tick() {
      var d = new Date();
      time.textContent = pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
      time.dateTime = d.toISOString();
      date.textContent = safe(function () {
        return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
      }, d.toDateString());
    }
    tick();
    return {
      node: head,
      tick: tick,
      render: function (snap) {
        var name = firstName();
        h1.textContent = M.greeting(snap.now.getHours()) + (name ? ", " + name : "");
        var T = snap.targets;
        var pace = M.paceToday(snap.weekMinutes, snap.todayMinutes, T.weekly, T.daily, snap.now);
        focus.textContent = M.focusLine({
          todayMinutes: snap.todayMinutes,
          weekMinutes: snap.weekMinutes,
          pace: pace,
          hasWeekly: T.hasWeekly
        });
      }
    };
  }

  // --- 4b. continue learning: the last lecture in progress ---------------------------------------------------
  function buildContinue() {
    var p = panel({ id: "continue", hue: "orange", span: 7, eyebrow: "Continue learning", title: "" });
    p.node.classList.add("dash-lead");
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      var item = snap.progress[0];
      if (!item) {
        p.title.textContent = snap.playlists.length ? "Pick a lecture to start" : "Start your first course";
        b.appendChild(
          el(
            "p",
            "n-plain",
            snap.playlists.length
              ? "Open a playlist and press play. Your place is saved, so you can pick up right here next time."
              : "Add a YouTube playlist, then press play. Your place is saved, so you can pick up right here next time."
          )
        );
        var go = nlink(snap.playlists.length ? "Open playlists" : "Add a playlist", AQ.routes.PLAYLISTS, "solid");
        go.classList.add("dash-lead__cta");
        b.appendChild(go);
        return;
      }
      var v = item.video,
        w = item.info;
      p.title.textContent = v.title;
      var grid = el("div", "dash-lead__grid");
      var plate = el("figure", "dash-plate");
      var img = el("img");
      img.src = "https://i.ytimg.com/vi/" + v.id + "/mqdefault.jpg";
      img.alt = "";
      img.loading = "lazy";
      img.width = 320;
      img.height = 180;
      img.addEventListener("error", function () {
        img.style.visibility = "hidden";
      });
      plate.appendChild(img);
      grid.appendChild(plate);

      var text = el("div", "dash-lead__text");
      var from = el("p", "dash-lead__from", "From ");
      from.appendChild(link(item.playlist.name, AQ.routes.playlist(item.playlist.id)));
      text.appendChild(from);
      var prog = el("div", "dash-lead__progress");
      var line = el("p", "dash-lead__time");
      line.appendChild(el("span", "n-num", clock(w.pos) + (w.dur ? " of " + clock(w.dur) : "")));
      line.appendChild(el("span", null, w.state === "done" ? "Finished" : w.pct + "% watched"));
      prog.appendChild(line);
      prog.appendChild(meter(w.state === "done" ? 1 : w.pct, w.state === "done" ? 1 : 100, "Lecture progress"));
      text.appendChild(prog);

      var actions = el("div", "dash-actions");
      var resume = nbtn(w.state === "done" ? "Watch again" : "Resume at " + clock(w.pos), "solid", function () {
        AQ.player.open({
          queue: item.playlist.videos.slice(),
          index: item.index,
          opener: resume,
          restore: function () {
            return document.querySelector("#dash-continue .n-btn--solid");
          }
        });
      });
      if (w.state === "done") resume.setAttribute("aria-label", "Watch " + v.title + " again");
      else resume.setAttribute("aria-label", "Resume " + v.title + " at " + clock(w.pos));
      actions.appendChild(resume);
      actions.appendChild(nlink("Open playlist", AQ.routes.playlist(item.playlist.id), "line"));
      text.appendChild(actions);
      grid.appendChild(text);
      b.appendChild(grid);
    }
    return { node: p.node, render: render };
  }

  // --- 4c. weekly goal: ring, status, forecast, and the goals editor ------------------------------------------
  function buildWeekly() {
    var p = panel({
      id: "weekly",
      hue: "green",
      span: 5,
      eyebrow: "Weekly goal",
      title: "Are you on track this week?",
      help: "Your study minutes from Monday to Sunday against your weekly goal. Set the goal below."
    });
    var main = el("div");
    p.body.appendChild(main);

    // The goals editor (goals.js) is mounted once and keeps itself up to date.
    var editor = el("div", "dash-goals");
    var goalsView = null;
    var editorOpen = false;
    var toggleBtn = disclosure("Set or edit your goals", "Hide goals", editor, false, function (open) {
      editorOpen = open;
      if (open && !goalsView && AQ.goalsView)
        goalsView = safe(function () {
          return AQ.goalsView.mount(editor);
        }, null);
      if (open) {
        var add = editor.querySelector(".gl-add");
        if (add) add.focus();
      }
    });
    p.body.appendChild(toggleBtn);
    p.body.appendChild(editor);

    function render(snap) {
      main.textContent = "";
      var T = snap.targets;
      if (!T.hasWeekly) {
        main.appendChild(big(snap.weekMinutes, "min studied this week"));
        main.appendChild(
          el(
            "p",
            "n-plain",
            "You have not set a weekly goal yet. Add a minutes goal (per day or per week) and this panel tells you if you are on track."
          )
        );
        if (snap.lastWeekMinutes > 0)
          main.appendChild(el("p", "n-plain", "Last week you studied " + M.fmtMinutes(snap.lastWeekMinutes) + "."));
      } else {
        var goal = T.weekly,
          w = M.weekly(snap.weekMinutes, goal, snap.now);
        var bodyGrid = el("div", "dash-core");
        var fig = el("figure", "dash-core__ring");
        fig.appendChild(ring(snap.weekMinutes / goal));
        var cap = el("figcaption", "dash-core__centre");
        cap.appendChild(el("span", "dash-core__num n-num", String(snap.weekMinutes)));
        cap.appendChild(el("span", "dash-core__unit", "of " + goal + " min"));
        fig.appendChild(cap);
        fig.setAttribute("aria-label", snap.weekMinutes + " of " + goal + " minutes this week");
        bodyGrid.appendChild(fig);

        var text = el("div", "dash-core__text");
        var good = w.onTrack;
        var status = el("p", "dash-status" + (good ? " is-good" : w.started ? " is-warn" : ""));
        status.appendChild(el("span", "dash-status__mark", good ? "\u2713" : w.started ? "!" : "\u00b7"));
        status.lastChild.setAttribute("aria-hidden", "true");
        status.appendChild(
          el(
            "span",
            null,
            w.reached
              ? "Goal reached for this week."
              : !w.started
                ? "Not started yet. About " + w.perDay + " min a day reaches your goal."
                : (good ? "On track: " : "Behind: ") + w.toGo + " min to go, about " + w.perDay + " min a day."
          )
        );
        text.appendChild(status);
        if (w.started && !w.reached) {
          var f = el("p", "n-plain", "At this rate you will study about ");
          f.appendChild(el("b", null, M.fmtMinutes(w.forecast)));
          f.appendChild(document.createTextNode(" this week."));
          text.appendChild(f);
        }
        if (snap.lastWeekMinutes > 0)
          text.appendChild(el("p", "n-plain", "Last week you studied " + M.fmtMinutes(snap.lastWeekMinutes) + "."));
        bodyGrid.appendChild(text);
        main.appendChild(bodyGrid);
      }
      var strip = el("dl", "dash-strip");
      [
        ["Lectures finished this week", snap.finishedWeek],
        ["Notes made this week", snap.notesWeek]
      ].forEach(function (r) {
        var d = el("div");
        d.appendChild(el("dt", null, r[0]));
        d.appendChild(el("dd", "n-num", String(r[1])));
        strip.appendChild(d);
      });
      main.appendChild(strip);
      if (!editorOpen)
        toggleBtn.querySelector("span").textContent = T.hasWeekly ? "Edit your goals" : "Set a weekly goal";
    }
    return {
      node: p.node,
      render: render,
      destroy: function () {
        if (goalsView && goalsView.destroy) goalsView.destroy();
      }
    };
  }

  // --- 4d. daily streak: days in a row, this week, the last 30 days ------------------------------------------
  var LEGEND = [
    ["done", "Studied"],
    ["partial", "Partly"],
    ["missed", "Missed"],
    ["today", "Today"]
  ];
  function weekRow(cells) {
    var ol = el("ol", "wk dash-wk");
    ol.setAttribute("aria-label", "This week");
    cells.forEach(function (c) {
      var li = el("li", "wk__day wk__day--" + c.state + (c.isToday ? " is-today" : ""));
      li.setAttribute("aria-label", M.cellLabel(c));
      li.title = c.state === "future" ? c.long : c.long + ": " + c.minutes + " min";
      var cell = el("span", "wk__cell");
      cell.setAttribute("aria-hidden", "true");
      var lab = el("span", "wk__label", c.label.charAt(0));
      lab.setAttribute("aria-hidden", "true");
      li.appendChild(cell);
      li.appendChild(lab);
      ol.appendChild(li);
    });
    var legend = el("ul", "wk-legend");
    legend.setAttribute("aria-hidden", "true");
    LEGEND.forEach(function (l) {
      var li = el("li", "wk__day--" + l[0] + (l[0] === "today" ? " is-today" : ""));
      li.appendChild(el("span", "wk__cell"));
      li.appendChild(document.createTextNode(l[1]));
      legend.appendChild(li);
    });
    var frag = document.createDocumentFragment();
    frag.appendChild(ol);
    frag.appendChild(legend);
    return frag;
  }
  function calendarView(cal, target) {
    var box = el("div", "dash-cal");
    var headRow = el("div", "dash-cal__head");
    headRow.setAttribute("aria-hidden", "true");
    ["M", "T", "W", "T", "F", "S", "S"].forEach(function (l) {
      headRow.appendChild(el("span", null, l));
    });
    box.appendChild(headRow);
    var grid = el("ol", "dash-cal__grid");
    grid.setAttribute("aria-label", "Minutes studied per day, last 30 days");
    for (var i = 0; i < cal.lead; i++) {
      var padLi = el("li", "dash-cal__pad");
      padLi.setAttribute("aria-hidden", "true");
      grid.appendChild(padLi);
    }
    cal.days.forEach(function (d) {
      var li = el("li", "dash-cal__day l" + d.level + (d.isToday ? " is-today" : ""));
      li.setAttribute(
        "aria-label",
        d.weekday + " " + d.day + (d.isToday ? " (today)" : "") + ": " + plural(d.minutes, "minute")
      );
      li.title = d.weekday + " " + d.day + ": " + d.minutes + " min";
      var n = el("span", null, String(d.day));
      n.setAttribute("aria-hidden", "true");
      li.appendChild(n);
      grid.appendChild(li);
    });
    box.appendChild(grid);
    var half = Math.round(target / 2);
    var levels = [
      "No study",
      "Under " + half + " min",
      half + " to " + (target - 1) + " min",
      target + " to " + (target * 2 - 1) + " min",
      M.fmtMinutes(target * 2) + " or more"
    ];
    var legend = el("ul", "dash-cal__legend");
    levels.forEach(function (label, i) {
      var li = el("li");
      var sw = el("i", "l" + i);
      sw.setAttribute("aria-hidden", "true");
      li.appendChild(sw);
      li.appendChild(document.createTextNode(label));
      legend.appendChild(li);
    });
    box.appendChild(legend);
    return box;
  }
  function buildStreak() {
    var p = panel({
      id: "streak",
      hue: "red",
      span: 4,
      eyebrow: "Daily streak",
      title: "Did you study each day?",
      help: "Your streak counts the days in a row on which you watched a lecture or made notes."
    });
    var calOpen = false;
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      var st = snap.streak,
        target = snap.targets.daily;
      b.appendChild(
        big(
          st.current,
          (st.current === 1 ? "day" : "days") + " in a row",
          "Best run: " + plural(st.longest || 0, "day")
        )
      );
      if (!st.current && !snap.todayMinutes)
        b.appendChild(el("p", "n-plain", "Start your streak today: watch any lecture."));
      else if (st.state === "at-risk") b.appendChild(el("p", "n-plain", "Study today to keep your streak going."));
      b.appendChild(el("h3", "n-sub", "This week"));
      b.appendChild(weekRow(M.weekCells(snap.week, snap.tIdx, target)));
      b.appendChild(el("p", "dash-note", "A box is full when you study " + target + " minutes that day."));

      var region = el("div", "dash-cal-wrap");
      region.id = "dash-streak-calendar";
      var cal = M.calendar(snap.rows30, target);
      var said = el("p", "n-plain", "You studied on ");
      said.appendChild(el("b", null, cal.active + " of the last 30 days"));
      said.appendChild(document.createTextNode("."));
      region.appendChild(said);
      region.appendChild(calendarView(cal, target));
      b.appendChild(
        disclosure("Show the last 30 days", "Hide the last 30 days", region, calOpen, function (open) {
          calOpen = open;
        })
      );
      b.appendChild(region);
    }
    return { node: p.node, render: render };
  }

  // --- 4e. today ---------------------------------------------------------------------------------------------
  function buildToday() {
    var p = panel({
      id: "today",
      hue: "teal",
      span: 4,
      eyebrow: "Today",
      title: "How is today going?",
      help: "Minutes you studied today against your daily target. Set the target with a minutes goal."
    });
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      var target = snap.targets.daily,
        m = snap.todayMinutes,
        left = Math.max(0, target - m);
      b.appendChild(big(m, "of " + target + " min"));
      b.appendChild(meter(m, target, m + " of " + target + " minutes today"));
      b.appendChild(
        el(
          "p",
          "n-plain",
          m === 0
            ? "No study time yet today. Watch a lecture to start."
            : left === 0
              ? "You reached today's target. Well done."
              : left + " more minutes to reach today's target."
        )
      );
      b.appendChild(
        rows([
          ["Study sessions today", String(snap.todaySessions)],
          ["Longest session (30 days)", M.fmtMinutes(snap.stats30.longest)],
          ["Deep-work sessions (30 days)", String(snap.stats30.deep), M.DEEP_WORK_MIN + " minutes or longer in one go"]
        ])
      );
    }
    return { node: p.node, render: render };
  }

  // --- 4f. badges ----------------------------------------------------------------------------------------------
  // Line icons on a 24 px grid, one per streak badge.
  var BADGE_ICONS = {
    spark: "M12 2c1 5 6 7 6 13a6 6 0 0 1-12 0c0-3 2-5 3-7 .5 2 1.5 3 3 3-1-4 0-6 0-9Z",
    blaze: "M4 6h16v14H4zM4 10h16M8 3v5M16 3v5M8 14l2 2 4-4",
    inferno: "M7 4h10v4a5 5 0 0 1-10 0zM7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4M12 13v4M8 21h8M9 17h6",
    supernova: "M12 3l2.5 5.5 6 .6-4.5 4 1.3 5.9L12 16l-5.3 3 1.3-5.9-4.5-4 6-.6z"
  };
  function buildBadges() {
    var p = panel({
      id: "badges",
      hue: "amber",
      span: 4,
      eyebrow: "Badges",
      title: "",
      help: "Badges reward studying several days in a row. Each one unlocks once your best run reaches its number of days."
    });
    function render(snap) {
      var b = p.body,
        bd = snap.badges;
      b.textContent = "";
      p.title.textContent = bd.earned + " of " + bd.list.length + " badges earned";
      if (!bd.list.length) {
        b.appendChild(el("p", "n-plain", "Badges will show up here."));
        return;
      }
      if (bd.next) {
        var next = el("div", "dash-next n-well");
        next.appendChild(el("p", "dash-next__label", "Next badge"));
        next.appendChild(el("p", "dash-next__name", bd.next.name));
        next.appendChild(meter(bd.next.pct, 100, bd.next.name + " progress"));
        next.appendChild(el("p", "dash-next__hint", "To unlock: " + bd.next.hint + "."));
        b.appendChild(next);
      } else b.appendChild(el("p", "n-plain", "You have earned every badge. Keep the streak going."));
      var ul = el("ul", "dash-medals");
      bd.list.forEach(function (x) {
        var li = el("li", "n-medal" + (x.earned ? " is-earned" : ""));
        li.setAttribute("data-badge", x.id);
        li.title = x.criteria || x.name;
        var ic = el("span", "n-medal__icon");
        ic.setAttribute("aria-hidden", "true");
        var s = svg("svg", { viewBox: "0 0 24 24", width: "22", height: "22", focusable: "false" });
        s.appendChild(svg("path", { d: BADGE_ICONS[x.id] || BADGE_ICONS.supernova }));
        ic.appendChild(s);
        li.appendChild(ic);
        li.appendChild(el("span", "n-medal__name", x.name));
        li.appendChild(el("span", "n-medal__when", x.earned ? "Earned" : "Locked, " + x.pct + "% done"));
        ul.appendChild(li);
      });
      b.appendChild(ul);
    }
    return { node: p.node, render: render };
  }

  // --- 4g. trend: minutes per day against the week before ----------------------------------------------------------
  function buildTrend() {
    var prefs = { long: true, weekends: true };
    var p = panel({
      id: "trend",
      hue: "teal",
      span: 7,
      eyebrow: "Trend",
      title: "Are you studying more or less?",
      help: "Each bar is one day. Taller bars mean more minutes studied that day. The dashed line is your daily target."
    });
    var last = null;
    p.tools.appendChild(
      toggle("14 days", prefs.long, function (v) {
        prefs.long = v;
        if (last) render(last);
      })
    );
    p.tools.appendChild(
      toggle("Weekends", prefs.weekends, function (v) {
        prefs.weekends = v;
        if (last) render(last);
      })
    );
    var SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    function render(snap) {
      last = snap;
      var b = p.body;
      b.textContent = "";
      var tr = M.trend(snap.rows30.slice(-14));
      b.appendChild(el("p", "n-plain dash-lead-line", tr.sentence));
      var n = prefs.long ? 14 : 7;
      var pts = snap.rows30.slice(-n).map(function (r, i, arr) {
        var parts = String(r.date).split("-");
        var d = new Date(+parts[0], parts[1] - 1, +parts[2]);
        var wd = M.todayIndex(d);
        return {
          label: SHORT[wd],
          long: d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" }),
          minutes: Math.round(+r.minutes || 0),
          weekend: wd >= 5,
          today: i === arr.length - 1
        };
      });
      if (!prefs.weekends)
        pts = pts.filter(function (x) {
          return !x.weekend;
        });
      var total = pts.reduce(function (a, x) {
        return a + x.minutes;
      }, 0);
      var tot = el("p", "dash-total");
      tot.appendChild(el("span", "n-num", String(total)));
      tot.appendChild(
        document.createTextNode(" min in the last " + n + " days" + (prefs.weekends ? "" : " (weekdays only)"))
      );
      b.appendChild(tot);

      var target = snap.targets.daily;
      var max = Math.max(target * 1.5, 1);
      pts.forEach(function (x) {
        if (x.minutes > max) max = x.minutes;
      });
      var fig = el("figure", "dash-bars");
      fig.setAttribute("role", "img");
      fig.setAttribute(
        "aria-label",
        "Minutes per day: " +
          pts
            .map(function (x) {
              return (x.today ? "today" : x.label) + " " + x.minutes;
            })
            .join(", ") +
          "."
      );
      var plot = el("div", "dash-bars__plot");
      plot.setAttribute("aria-hidden", "true");
      var line = el("span", "dash-bars__line");
      line.style.bottom = (target / max) * 100 + "%";
      line.appendChild(el("span", null, target + " min"));
      plot.appendChild(line);
      var axis = el("div", "dash-bars__axis");
      axis.setAttribute("aria-hidden", "true");
      pts.forEach(function (x, i) {
        var col = el("span", "dash-bars__col");
        col.title = x.long + ": " + x.minutes + " min";
        var bar = el("span", "dash-bars__bar" + (x.today ? " is-today" : ""));
        bar.style.height = (x.minutes / max) * 100 + "%";
        bar.style.setProperty("--i", String(i));
        col.appendChild(bar);
        plot.appendChild(col);
        axis.appendChild(
          el("span", x.today ? "is-today" : null, x.today ? "Today" : pts.length > 10 ? x.label.slice(0, 2) : x.label)
        );
      });
      fig.appendChild(plot);
      fig.appendChild(axis);
      b.appendChild(fig);
    }
    return { node: p.node, render: render };
  }

  // --- 4h. best time to study --------------------------------------------------------------------------------------
  function buildBestTime() {
    var p = panel({
      id: "best",
      hue: "teal",
      span: 5,
      eyebrow: "Best time to study",
      title: "When do you study best?",
      help: "Based on when you studied, over all the lectures you have watched. Taller bars mean more minutes in that hour."
    });
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      var bt = M.bestTime(snap.byHour, snap.heat);
      b.appendChild(el("p", "n-plain dash-lead-line", bt.sentence));
      var max = Math.max.apply(null, [1].concat(snap.byHour));
      var fig = el("figure", "dash-hours");
      fig.setAttribute("role", "img");
      fig.setAttribute(
        "aria-label",
        bt.peakHour >= 0 ? "Most study happens around " + M.hourName(bt.peakHour) + "." : "No study hours yet."
      );
      var plot = el("div", "dash-hours__plot");
      plot.setAttribute("aria-hidden", "true");
      snap.byHour.forEach(function (m, h) {
        var col = el("span", "dash-hours__col");
        col.title = M.hourName(h) + ": " + Math.round(m) + " min";
        var bar = el("span", "dash-hours__bar" + (h === bt.peakHour ? " is-peak" : ""));
        bar.style.height = Math.max(m ? 6 : 2, (m / max) * 100) + "%";
        col.appendChild(bar);
        plot.appendChild(col);
      });
      fig.appendChild(plot);
      var axis = el("div", "dash-hours__axis");
      axis.setAttribute("aria-hidden", "true");
      ["Night", "Morning", "Afternoon", "Evening"].forEach(function (t) {
        axis.appendChild(el("span", null, t));
      });
      fig.appendChild(axis);
      var ticks = el("div", "dash-hours__ticks");
      ticks.setAttribute("aria-hidden", "true");
      ["12 am", "6 am", "12 pm", "6 pm", "12 am"].forEach(function (t) {
        ticks.appendChild(el("span", null, t));
      });
      fig.appendChild(ticks);
      b.appendChild(fig);
    }
    return { node: p.node, render: render };
  }

  // --- 4i. playlists: a short summary, the Playlists page does the rest ------------------------------------------
  // Finish estimate: minutes left on the playlist / minutes a day spent on it over the last 14 days.
  function finishText(pl, pr, sessions, now) {
    var from = startOfDay(now).getTime() - 13 * DAY,
      min = 0;
    sessions.forEach(function (s) {
      if (s.playlistId === pl.id && new Date(s.start).getTime() >= from) min += +s.minutes || 0;
    });
    var rate = min / 14,
      left = Math.max(0, (pr.totalSec - pr.watchedSec) / 60);
    if (rate <= 0 || !left) return "";
    var d = safe(function () {
      return AQ.eta.describe(Math.ceil(left / rate), now);
    }, null);
    return d ? "Finish " + d.long : "";
  }
  function buildPlaylists() {
    var p = panel({
      id: "playlists",
      hue: "blue",
      span: 4,
      eyebrow: "Playlists",
      title: "How far along are your courses?",
      help: "The share of each playlist's video time you have watched. Open Playlists to manage them."
    });
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      if (!snap.playlists.length) {
        b.appendChild(el("p", "n-plain", "Add a YouTube playlist and it becomes a course with its progress here."));
        b.appendChild(nlink("Add a playlist", AQ.routes.PLAYLISTS, "line"));
        return;
      }
      var list = snap.playlists
        .map(function (pl) {
          return { pl: pl, pr: AQ.store.progress(pl) };
        })
        .sort(function (a, c) {
          var ao = a.pr.pct > 0 && a.pr.pct < 100,
            co = c.pr.pct > 0 && c.pr.pct < 100;
          return ao !== co ? (ao ? -1 : 1) : c.pr.pct - a.pr.pct;
        })
        .slice(0, 4);
      var ul = el("ul", "dash-courses");
      list.forEach(function (x) {
        var li = el("li");
        var a = link("", AQ.routes.playlist(x.pl.id), "dash-course");
        var top = el("span", "dash-course__top");
        top.appendChild(el("span", "dash-course__name", x.pl.name));
        top.appendChild(el("span", "dash-course__pct n-num", x.pr.pct + "%"));
        a.appendChild(top);
        a.appendChild(meter(x.pr.pct, 100, x.pl.name + " progress"));
        var meta = x.pr.done + " of " + plural(x.pr.total, "lecture") + " finished";
        var fin = x.pr.pct > 0 && x.pr.pct < 100 ? finishText(x.pl, x.pr, snap.sessions, snap.now) : "";
        a.appendChild(el("span", "dash-course__meta", fin ? meta + " · " + fin : meta));
        li.appendChild(a);
        ul.appendChild(li);
      });
      b.appendChild(ul);
      var more = snap.playlists.length > list.length ? "All " + snap.playlists.length + " playlists" : "Open playlists";
      b.appendChild(link(more, AQ.routes.PLAYLISTS, "n-link dash-more"));
    }
    return { node: p.node, render: render };
  }

  // --- 4j. recent notes -----------------------------------------------------------------------------------------------
  function buildNotes() {
    var p = panel({
      id: "notes",
      hue: "violet",
      span: 4,
      eyebrow: "Notes",
      title: "Your latest notes",
      help: "The last lectures you made notes for. Open one to read it next to the video."
    });
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      if (!snap.notes.length) {
        b.appendChild(
          el("p", "n-plain", "Notes you make for a lecture are listed here. Press \u201cGet notes\u201d on any video.")
        );
        return;
      }
      var ul = el("ul", "dash-notes");
      snap.notes.forEach(function (n) {
        var li = el("li");
        var a = link("", "#/playlist/" + n.playlist.id + "/notes/" + n.videoId, "dash-note-row");
        a.appendChild(el("span", "dash-note-row__title", n.title));
        a.appendChild(el("span", "dash-note-row__meta", n.playlist.name + " · " + AQ.util.timeAgo(n.start)));
        li.appendChild(a);
        ul.appendChild(li);
      });
      b.appendChild(ul);
    }
    return { node: p.node, render: render };
  }

  // --- 4k. AI assistant -----------------------------------------------------------------------------------------------
  function buildAssistant() {
    var p = panel({
      id: "ai",
      hue: "violet",
      span: 4,
      eyebrow: "AI assistant",
      title: "Ask your notes a question",
      help: "The assistant answers from your own notes and links each answer to the moment in the video."
    });
    function render(snap) {
      var b = p.body;
      b.textContent = "";
      var n = snap.notesReady;
      b.appendChild(
        el(
          "p",
          "n-plain",
          n
            ? "Ask anything about the " +
                plural(n, "lecture") +
                " you have notes for. Each answer shows where it came from."
            : "Make notes for a lecture first, then ask questions about them here."
        )
      );
      b.appendChild(nlink(n ? "Ask a question" : "Open the assistant", "#/ai", n ? "solid" : "line"));
    }
    return { node: p.node, render: render };
  }

  // --- 4l. reminders: the sticky notes (sticky-board.js) ------------------------------------------------------------
  function buildReminders() {
    var p = panel({
      id: "reminders",
      hue: "amber",
      span: 12,
      eyebrow: "Sticky notes",
      title: "What do you want to remember?",
      help: "Short notes to yourself, like \u201crevise chapter 3\u201d. They stay on this dashboard until you remove them."
    });
    var slot = el("div", "dash-board");
    p.body.appendChild(slot);
    // The full board with its editor opens in the app dialog.
    function openBoard(opts, opener) {
      if (!AQ.dialog || !AQ.stickyBoard) return;
      var full = null;
      var d = AQ.dialog.open({
        kind: "Sticky notes",
        title: "Your sticky notes",
        wide: true,
        opener: opener || document.activeElement,
        onClose: function () {
          if (full && full.destroy) full.destroy();
        }
      });
      full = safe(function () {
        return AQ.stickyBoard.full(d.body, opts);
      }, null);
    }
    var view = AQ.stickyBoard
      ? safe(function () {
          return AQ.stickyBoard.compact(slot, {
            onOpenNote: function (id) {
              openBoard({ openId: id });
            },
            onNew: function () {
              openBoard({ startNew: true });
            }
          });
        }, null)
      : null;
    if (!view) slot.appendChild(el("p", "n-plain", "Sticky notes are not available right now."));
    return {
      node: p.node,
      render: function () {},
      destroy: function () {
        if (view && view.destroy) view.destroy();
      }
    };
  }

  // ===== 5. mount =====
  /**
   * Draws the dashboard into `container` and keeps it live: it redraws when the activity log, streak,
   * goals, playlists or notes change, and at midnight. The clock ticks on its own.
   * @param {HTMLElement} container
   * @returns {{destroy: function(): void}}
   */
  function mount(container) {
    var root = el("div", "dash");
    var header = buildHeader();
    root.appendChild(header.node);

    var parts = [
      buildContinue(),
      buildWeekly(),
      buildStreak(),
      buildToday(),
      buildBadges(),
      buildTrend(),
      buildBestTime(),
      buildPlaylists(),
      buildNotes(),
      buildAssistant(),
      buildReminders()
    ];
    var grid = el("div", "n-grid dash-grid");
    parts.forEach(function (x) {
      grid.appendChild(x.node);
    });
    root.appendChild(grid);
    container.appendChild(root);

    var alive = true,
      timer = 0,
      day = dayKey(new Date());
    function renderAll() {
      timer = 0;
      if (!alive) return;
      var snap = snapshot();
      header.render(snap);
      parts.forEach(function (x) {
        safe(function () {
          x.render(snap);
        });
      });
    }
    // Several stores can change in one go (a watched video updates progress, activity and streak).
    function schedule() {
      if (alive && !timer) timer = setTimeout(renderAll, 120);
    }
    renderAll();

    var unsubs = [];
    [AQ.activity, AQ.streak, AQ.goals, AQ.notesJobs, AQ.sticky].forEach(function (src) {
      var u =
        src && typeof src.subscribe === "function"
          ? safe(function () {
              return src.subscribe(schedule);
            }, null)
          : null;
      if (typeof u === "function") unsubs.push(u);
    });
    AQ.store.subscribe(schedule); // store.subscribe has no unsubscribe; `alive` makes it a no-op after destroy

    var tick = setInterval(function () {
      header.tick();
      var k = dayKey(new Date());
      if (k !== day) {
        day = k;
        renderAll(); // a new day: today's numbers start again
      }
    }, 1000);
    function onVisible() {
      if (!document.hidden) schedule();
    }
    document.addEventListener("visibilitychange", onVisible);

    return {
      destroy: function () {
        alive = false;
        clearTimeout(timer);
        clearInterval(tick);
        document.removeEventListener("visibilitychange", onVisible);
        unsubs.forEach(function (u) {
          safe(u);
        });
        parts.forEach(function (x) {
          if (x.destroy) safe(x.destroy);
        });
        root.remove();
      }
    };
  }

  /**
   * The "Coming soon" screen for routes that have no page yet.
   * @param {HTMLElement} container
   * @param {{title: string, text: string}} opts
   * @returns {{destroy: function(): void}}
   */
  function mountSoon(container, opts) {
    var box = el("section", "n-panel dash-soon");
    box.appendChild(el("p", "n-eyebrow", "Coming soon"));
    box.appendChild(el("h1", "n-panel__title", opts.title));
    box.appendChild(el("p", "n-plain", opts.text));
    box.appendChild(nlink("Back to the dashboard", AQ.routes.HOME, "line"));
    container.appendChild(box);
    return {
      destroy: function () {
        box.remove();
      }
    };
  }

  AQ.dashboardView = { mount: mount };
  AQ.comingSoonView = { mount: mountSoon };
})();
