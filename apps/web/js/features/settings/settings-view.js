/* =====================================================================================================
   settings-view.js - the Settings page (#/settings, AQ.settingsView)

   What this file does:
     Draws the account's Settings page:
       - "AI keys": one row per AI provider with its state (connected •••• last4, failing, not connected)
         and Connect / Replace / Test / Remove, plus "Which AI does what", a provider picker per task;
       - "Your data": export / import this browser's data as a file (features/settings/data-transfer.js);
       - "About": the app version, commit and notes format the server reports (GET /api/v1/health).
     When notes or Smart arrange sent the user here (ai-keys.js), the setup card for that provider opens
     straight away and the action they clicked continues after the key is saved.

   How it fits:
     app.js calls `AQ.settingsView.mount(view)` for #/settings and `destroy()` when leaving. The page is
     reached from the profile menu (features/profile/profile.js). Data and the setup card come from
     features/ai/ai-keys.js (AQ.aiKeys), which keeps keys and task picks in IndexedDB; only "Test" asks the
     server (POST /api/v1/ai/keys/<provider>/test, key in the X-AQ-AI-Key header). Styles: css/ai.css.

   Security:
     Keys stay in this browser. This page only shows their last 4 characters; the setup card (ai-keys.js)
     tests and saves them. All text is written with textContent, never innerHTML.

   Start reading at:
     `mount()`, then `paint()`.
   ===================================================================================================== */

/* AQ.settingsView.mount(container) -> { destroy() } */
(function () {
  "use strict";
  var AQ = (window.AQ = window.AQ || {});
  var u = AQ.util,
    el = u.el;

  // ===== 1. Small helpers =====
  function btn(label, cls, key) {
    var b = el("button", cls || "btn btn--ghost btn--sm", label);
    b.type = "button";
    if (key) b.setAttribute("data-k", key);
    return b;
  }
  function badgeOf(p) {
    var tail = p.last4 ? " •••• " + p.last4 : "";
    if (p.connected && p.status === "failing") return { cls: "fail", text: "⚠ Failing" + tail };
    if (p.connected) return { cls: "ok", text: "✓ Connected" + tail };
    if (p.serverKey) return { cls: "server", text: "Server key" };
    return { cls: "none", text: "✗ Not connected" };
  }

  /* "About": the version and commit the server runs, so a deployed copy and a local one compare at a glance. */
  function aboutSection() {
    var sec = el("section", "ai-set__section");
    sec.setAttribute("aria-labelledby", "about-title");
    var h = el("h2", "ai-set__section-title", "About");
    h.id = "about-title";
    sec.appendChild(h);
    var card = el("div", "ai-set__card");
    var line = el("p", "ai-set__note muted", "Reading the version…");
    line.setAttribute("role", "status");
    card.appendChild(line);
    sec.appendChild(card);
    var health = AQ.api && AQ.api.health ? AQ.api.health() : Promise.resolve(null);
    health.then(function (hl) {
      line.textContent = versionText(hl, true) || "The AQspace server is not reachable, so its version is unknown.";
    });
    return sec;
  }
  /**
   * "v0.5.0 · a1b2c3d4e5f6 · notes format 1" from a /health reply ("" when it carries no version).
   * @param {object|null} h The /api/v1/health reply.
   * @param {boolean} [long] Add the notes format and a worker that runs another commit.
   * @returns {string}
   */
  /* "Free daily usage": what is left today of the free AI uses on the server's own key
     (GET /api/v1/ai/quota). Tasks without a limit show "No daily limit"; a server without the endpoint
     shows a short note instead of failing. */
  var QUOTA_TASKS = [
    { id: "notes", label: "New notes" },
    { id: "smart", label: "Smart arrange" },
    { id: "assistant", label: "Assistant questions" }
  ];
  function quotaSection() {
    var sec = el("section", "ai-set__section");
    sec.setAttribute("aria-labelledby", "ai-quota-title");
    var h = el("h2", "ai-set__section-title", "Free daily usage");
    h.id = "ai-quota-title";
    sec.appendChild(h);
    var card = el("div", "ai-set__card ai-quota");
    var status = el("p", "ai-set__note muted", "Reading today's free usage…");
    card.appendChild(status);
    card.appendChild(
      el(
        "p",
        "ai-quota__hint",
        "Notes that are already in the shared library are always free. Adding your own key in AI keys above removes these limits."
      )
    );
    sec.appendChild(card);
    var ask =
      AQ.api && AQ.api.request
        ? AQ.api.request("GET", "/api/v1/ai/quota", undefined, { timeout: 8000 })
        : Promise.resolve(null);
    ask
      .then(
        function (r) {
          return r && r.status === 200 && r.json && r.json.tasks ? r.json.tasks : null;
        },
        function () {
          return null;
        }
      )
      .then(function (tasks) {
        if (!tasks || !AQ.quota) {
          status.textContent = "Today's free usage could not be read right now.";
          return;
        }
        var list = el("ul", "ai-quota__list");
        QUOTA_TASKS.forEach(function (t) {
          var line = AQ.quota.taskLine(tasks[t.id]);
          var li = el("li", "ai-quota__row");
          li.appendChild(el("span", "ai-quota__task", t.label));
          li.appendChild(el("span", "ai-quota__left" + (line.unlimited ? " muted" : ""), line.text));
          list.appendChild(li);
        });
        status.replaceWith(list);
      });
    return sec;
  }

  function versionText(h, long) {
    if (!h || typeof h.version !== "string" || !h.version) return "";
    var parts = ["v" + h.version.replace(/^v/, "").slice(0, 20)];
    if (typeof h.commit === "string" && h.commit) parts.push(h.commit.slice(0, 12));
    if (long && h.notesFormat != null) parts.push("notes format " + String(h.notesFormat).slice(0, 10));
    var w = h.worker;
    if (long && w && typeof w.commit === "string" && w.commit && w.commit !== h.commit)
      parts.push("worker " + w.commit.slice(0, 12));
    return parts.join(" · ");
  }

  // ===== 2. The screen =====
  function mount(container) {
    var K = AQ.aiKeys;
    var root = el("section", "ai-set");
    root.setAttribute("aria-labelledby", "ai-set-title");
    var head = el("header", "ai-set__head");
    head.appendChild(el("p", "eyebrow", "Account"));
    var h1 = el("h1", "ai-set__title", "Settings");
    h1.id = "ai-set-title";
    h1.tabIndex = -1;
    h1.setAttribute("data-focus-fallback", "");
    head.appendChild(h1);
    root.appendChild(head);
    var keys = el("section", "ai-set__section");
    keys.setAttribute("aria-labelledby", "ai-keys-title");
    var kh = el("h2", "ai-set__section-title", "AI keys");
    kh.id = "ai-keys-title";
    keys.appendChild(kh);
    keys.appendChild(
      el(
        "p",
        "ai-set__lead",
        "Connect your own free AI keys. Each key is tested, then kept in this browser only: it is never stored on the AQspace server and travels only with the requests that need it. Only its last 4 characters are shown again."
      )
    );
    var body = el("div", "ai-set__body");
    keys.appendChild(body);
    root.appendChild(keys);
    root.appendChild(quotaSection());
    var syncSec = AQ.syncSection && AQ.syncSection.section();
    if (syncSec) root.appendChild(syncSec);
    if (AQ.dataTransfer) root.appendChild(AQ.dataTransfer.section());
    root.appendChild(aboutSection());
    container.appendChild(root);

    var destroyed = false,
      off = null;
    var phase = "loading";
    var rowMsg = {}; // provider -> {kind, text}
    var taskMsg = {}; // task -> {kind, text}
    var busy = {}; // "test:groq" ... -> true

    if (!K) {
      body.appendChild(el("p", "ai-set__note", "The AI settings could not be loaded. Reload the page to try again."));
      return {
        destroy: function () {
          if (root.parentNode) root.parentNode.removeChild(root);
        }
      };
    }

    function focusKey() {
      var a = document.activeElement;
      return a && body.contains(a) ? a.getAttribute("data-k") : null;
    }
    function findKey(k) {
      return k ? body.querySelector('[data-k="' + k + '"]') : null;
    }
    function rowFocus(pid) {
      return function () {
        return findKey("replace:" + pid) || findKey("connect:" + pid) || h1;
      };
    }

    function msgLine(m, cls) {
      var p = el("p", cls, m ? m.text : "");
      p.setAttribute("role", "status");
      if (m && m.kind) p.setAttribute("data-kind", m.kind);
      return p;
    }

    function paintError() {
      var box = el("div", "ai-set__card ai-set__empty");
      box.setAttribute("role", "alert");
      box.appendChild(el("h2", "ai-set__h2", "Could not read your AI keys"));
      box.appendChild(
        el(
          "p",
          "muted",
          "This browser did not let AQspace read its saved data. Check that site data is allowed, then try again."
        )
      );
      var again = btn("Try again", "btn btn--ghost btn--sm", "again");
      again.addEventListener("click", load);
      box.appendChild(again);
      body.appendChild(box);
    }

    function providerRows(d) {
      var sec = el("section", "ai-set__card");
      sec.setAttribute("aria-labelledby", "ai-prov-h");
      var h = el("h2", "ai-set__h2", "Providers");
      h.id = "ai-prov-h";
      sec.appendChild(h);
      var list = el("ul", "ai-list");
      var byId = {};
      d.providers.forEach(function (p) {
        if (p && p.id) byId[p.id] = p;
      });
      var ids = K.ORDER.slice();
      d.providers.forEach(function (p) {
        if (p && p.id && ids.indexOf(p.id) < 0 && K.PROVIDERS[p.id]) ids.push(p.id);
      });
      ids.forEach(function (pid) {
        var info = K.providerInfo(pid);
        var p = byId[pid] || { id: pid, label: info.label, connected: false, status: "missing", serverKey: false };
        var b = badgeOf(p);
        var li = el("li", "ai-row");
        li.setAttribute("data-state", b.cls);
        var main = el("div", "ai-row__main");
        var name = el("h3", "ai-row__name", p.label || info.label);
        main.appendChild(name);
        main.appendChild(el("span", "ai-badge ai-badge--" + b.cls, b.text));
        var uses = K.TASK_ORDER.filter(function (t) {
          return d.tasks[t] && d.tasks[t].provider === pid;
        }).map(function (t) {
          return K.TASKS[t].label;
        });
        var meta = [];
        if (uses.length) meta.push("Used for " + uses.join(", "));
        if (p.connected && p.checkedAt) meta.push("checked " + u.timeAgo(p.checkedAt));
        if (meta.length) main.appendChild(el("p", "ai-row__meta", meta.join(" · ")));
        li.appendChild(main);

        var acts = el("div", "ai-row__actions");
        var label = p.label || info.label;
        if (p.connected) {
          var rep = btn("Replace", "btn btn--ghost btn--sm", "replace:" + pid);
          rep.setAttribute("aria-label", "Replace " + label + " key");
          rep.addEventListener("click", function () {
            connect(pid, rep);
          });
          var test = btn(busy["test:" + pid] ? "Testing…" : "Test", "btn btn--ghost btn--sm", "test:" + pid);
          test.setAttribute("aria-label", "Test " + label + " key");
          test.disabled = !!busy["test:" + pid];
          test.addEventListener("click", function () {
            testKey(pid, label);
          });
          var rm = btn("Remove", "btn btn--danger btn--sm", "remove:" + pid);
          rm.setAttribute("aria-label", "Remove " + label + " key");
          rm.disabled = !!busy["remove:" + pid];
          rm.addEventListener("click", function () {
            removeKey(pid, label, rm);
          });
          acts.appendChild(rep);
          acts.appendChild(test);
          acts.appendChild(rm);
        } else {
          var con = btn("Connect", "btn btn--white btn--sm", "connect:" + pid);
          con.setAttribute("aria-label", "Connect " + label);
          con.addEventListener("click", function () {
            connect(pid, con);
          });
          acts.appendChild(con);
        }
        li.appendChild(acts);
        li.appendChild(msgLine(rowMsg[pid], "ai-row__status"));
        list.appendChild(li);
      });
      sec.appendChild(list);
      return sec;
    }

    function taskRows(d) {
      var sec = el("section", "ai-set__card");
      sec.setAttribute("aria-labelledby", "ai-task-h");
      var h = el("h2", "ai-set__h2", "Which AI does what");
      h.id = "ai-task-h";
      sec.appendChild(h);
      var list = el("ul", "ai-tasks");
      K.TASK_ORDER.forEach(function (task) {
        var t = d.tasks[task] || {};
        var meta = K.TASKS[task];
        var li = el("li", "ai-task");
        var lab = el("label", "ai-task__label");
        lab.htmlFor = "ai-task-" + task;
        lab.appendChild(el("span", "ai-task__name", meta.label));
        lab.appendChild(el("span", "ai-task__what", meta.what + (task === "doubts" ? " (coming soon)" : "")));
        li.appendChild(lab);

        var ctl = el("div", "ai-task__ctl");
        var sel = el("select", "ai-task__select");
        sel.id = "ai-task-" + task;
        sel.setAttribute("data-k", "task:" + task);
        // "" = no pick: the first provider with a saved key, else the usual default
        var nameOf = function (pid) {
          return (K.providerInfo(pid) || { label: pid }).label;
        };
        if (t["default"]) {
          var od = el("option", null, "Default (" + nameOf(t["default"]) + ")");
          od.value = "";
          sel.appendChild(od);
        }
        var ids = K.ORDER.slice();
        if (t.provider && ids.indexOf(t.provider) < 0 && t.provider !== t["default"]) ids.unshift(t.provider);
        ids.forEach(function (pid) {
          var o = el("option", null, nameOf(pid));
          o.value = pid;
          sel.appendChild(o);
        });
        var current = t.picked ? t.provider : "";
        sel.value = current;
        sel.disabled = !!busy["task:" + task];
        sel.addEventListener("change", function () {
          setTask(task, sel.value, current);
        });
        ctl.appendChild(sel);
        var pill = el("span", "ai-pill ai-pill--" + (t.ready ? "ok" : "warn"), t.ready ? "Ready" : "No key saved");
        ctl.appendChild(pill);
        if (!t.ready && t.provider && K.PROVIDERS[t.provider]) {
          var c = btn("Connect", "btn btn--ghost btn--sm", "tconnect:" + task);
          c.setAttribute("aria-label", "Connect " + K.providerInfo(t.provider).label + " for " + meta.label);
          c.addEventListener("click", function () {
            connect(t.provider, c, task);
          });
          ctl.appendChild(c);
        }
        li.appendChild(ctl);
        li.appendChild(msgLine(taskMsg[task], "ai-task__status"));
        list.appendChild(li);
      });
      sec.appendChild(list);
      return sec;
    }

    function paint() {
      if (destroyed) return;
      var k = focusKey();
      body.textContent = "";
      body.setAttribute("aria-busy", phase === "loading" ? "true" : "false");
      if (phase === "loading") {
        body.appendChild(el("p", "ai-set__note muted", "Loading your AI keys…"));
        return;
      }
      if (phase === "error") paintError();
      else {
        var d = K.state();
        body.appendChild(providerRows(d));
        body.appendChild(taskRows(d));
        body.appendChild(
          el(
            "p",
            "ai-set__foot muted",
            "Free keys have usage limits. If a key stops working it is marked “Failing”; replace it or test it again later."
          )
        );
      }
      var f = findKey(k);
      if (f && f.focus) f.focus();
    }

    // ===== 3. Actions =====
    function connect(pid, opener, task, after) {
      K.connect(pid, {
        opener: opener,
        task: task,
        restore: rowFocus(pid),
        onSaved: function () {
          rowMsg[pid] = { kind: "ok", text: "✓ Key works" };
          paint();
          if (typeof after === "function") after(); // e.g. the notes the user asked for before coming here
        }
      });
    }

    function testKey(pid, label) {
      var k = "test:" + pid;
      if (busy[k]) return;
      busy[k] = true;
      rowMsg[pid] = { kind: "busy", text: "Testing…" };
      paint();
      AQ.db
        .get("aiKeys", pid)
        .then(function (rec) {
          if (!rec || !rec.key) return { status: 404, json: null };
          return K.testKey(pid, rec.key);
        })
        .then(
          function (r) {
            busy[k] = false;
            var ok = r.status === 200 && r.json && r.json.status === "ok";
            if (ok) rowMsg[pid] = { kind: "ok", text: "✓ Key works" };
            else if (r.status === 200 && r.json)
              rowMsg[pid] = {
                kind: "error",
                text:
                  "⚠ " + (typeof r.json.error === "string" ? r.json.error.slice(0, 240) : label + " rejected the key.")
              };
            else if (r.status === 404) rowMsg[pid] = { kind: "error", text: "No " + label + " key is saved." };
            else rowMsg[pid] = { kind: "error", text: K.failText(r) };
            // only a clear answer about the key changes its state; a busy or offline server does not
            var verdict = ok ? "ok" : r.status === 200 ? "failing" : null;
            return (verdict ? K.markKey(pid, verdict) : Promise.resolve()).then(paint, paint);
          },
          function () {
            busy[k] = false;
            rowMsg[pid] = { kind: "error", text: "Could not reach the AQspace server to test the key." };
            paint();
          }
        );
    }

    function removeKey(pid, label, opener) {
      AQ.dialog.confirm(
        {
          title: "Remove your " + label + " key?",
          message:
            "Features that use " +
            label +
            " will ask for a key again (unless the server has its own key). The key is removed from this browser; you can connect it again at any time.",
          confirmLabel: "Remove key",
          danger: true,
          opener: opener,
          restore: rowFocus(pid)
        },
        function () {
          var k = "remove:" + pid;
          busy[k] = true;
          rowMsg[pid] = { kind: "busy", text: "Removing…" };
          paint();
          K.removeKey(pid).then(
            function () {
              busy[k] = false;
              rowMsg[pid] = { kind: "ok", text: label + " key removed." };
              paint();
            },
            function () {
              busy[k] = false;
              rowMsg[pid] = { kind: "error", text: "This browser could not remove the key. Reload and try again." };
              paint();
            }
          );
        }
      );
    }

    function setTask(task, provider, previous) {
      var k = "task:" + task;
      if (busy[k] || provider === previous) return;
      busy[k] = true;
      taskMsg[task] = { kind: "busy", text: "Saving…" };
      K.setTask(task, provider).then(
        function (d) {
          busy[k] = false;
          var t = (d && d.tasks && d.tasks[task]) || {},
            used = t.provider || provider,
            info = K.providerInfo(used);
          taskMsg[task] = {
            kind: "ok",
            text:
              K.TASKS[task].label +
              " now uses " +
              (info ? info.label : used) +
              (provider ? "" : " (default)") +
              (t.ready === false ? ". Connect a key to use it, unless the server has its own." : ".")
          };
          paint();
        },
        function () {
          busy[k] = false;
          taskMsg[task] = { kind: "error", text: "This browser could not save the choice." };
          paint(); // repaints the select with the stored (previous) provider
        }
      );
      paint();
    }

    // ===== 4. Loading =====
    function load() {
      if (!K.state()) {
        phase = "loading";
        paint();
      }
      K.refresh().then(
        function () {
          if (destroyed) return;
          phase = "ready";
          paint();
          openIntent();
        },
        function () {
          if (destroyed) return;
          phase = "error";
          paint();
        }
      );
    }

    /* Sent here by a feature that needs a key: open that provider's setup card and continue afterwards. */
    function openIntent() {
      var i = K.takeIntent ? K.takeIntent() : null;
      if (!i || !K.PROVIDERS[i.provider]) return;
      connect(i.provider, findKey("connect:" + i.provider) || findKey("replace:" + i.provider) || h1, i.task, i.run);
    }

    off = K.subscribe(function () {
      if (!destroyed && phase === "ready") paint();
    });
    if (K.state()) {
      phase = "ready";
      paint();
    } // instant repaint from the cache when the page re-renders
    load();

    return {
      destroy: function () {
        destroyed = true;
        if (off) {
          off();
          off = null;
        }
        if (root.parentNode) root.parentNode.removeChild(root);
      }
    };
  }

  AQ.settingsView = { mount: mount, versionText: versionText };
})();
