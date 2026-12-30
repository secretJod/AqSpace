/* =====================================================================================================
   sync-section.js - "Sync across devices" on the Settings page (AQ.syncSection)

   What this file does:
     Shows whether this account's data is kept in the user's Google Drive and lets the user:
       Turn on sync / Reconnect   opens Google's window (it must come from this click)
       Sync now                   runs a sync at once
       Disconnect Google Drive    stops syncing and revokes AQspace's access; the file stays in Drive
       Also sync my AI keys       off by default; turning it off removes the keys from Drive
     The status line says "Last synced <time>", or what is wrong (offline, needs reconnecting, failed).

   How it fits:
     Loaded by boot.js before settings-view.js, which calls `AQ.syncSection.section()` and appends it.
     All the work is in core/drive-sync.js; this file only draws its status() and calls it.

   Start reading at:
     `section()`.
   ===================================================================================================== */
(function () {
  "use strict";
  var AQ = (window.AQ = window.AQ || {});
  var el = AQ.util.el;

  /* An on/off switch with a bold title, a plain explanation under it and a warning line.
     It stays a native checkbox (same id, same change event); role="switch" makes it announce as on/off. */
  function option(id, title, hint, warn) {
    var row = el("label", "ai-opt");
    row.htmlFor = id;
    var box = el("input");
    box.type = "checkbox";
    box.id = id;
    box.className = "n-switch";
    box.setAttribute("role", "switch");
    var text = el("span", "ai-opt__text");
    text.appendChild(el("span", "ai-opt__title", title));
    text.appendChild(el("span", "ai-opt__hint", hint));
    if (warn) text.appendChild(el("span", "ai-opt__warn", warn));
    row.appendChild(box);
    row.appendChild(text);
    return { row: row, box: box };
  }

  function btn(label, cls) {
    var b = el("button", cls || "btn btn--ghost btn--sm", label);
    b.type = "button";
    return b;
  }
  function when(ms) {
    if (!ms) return "never";
    try {
      return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    } catch {
      return new Date(ms).toLocaleString();
    }
  }
  function statusText(s) {
    if (!s.enabled) return s.message || "Sync is off. Your data is kept in this browser only.";
    if (s.phase === "syncing") return "Syncing…";
    var last = "Last synced " + when(s.lastSyncedAt) + ".";
    if (s.phase === "idle") return "On. " + last;
    return s.message + " " + last;
  }

  /**
   * Build the "Sync across devices" section of the Settings page.
   * @returns {HTMLElement|null} A <section>, or null when sync cannot work here (local mode, no IndexedDB).
   */
  function section() {
    var S = AQ.driveSync;
    if (!S || !S.status().available) return null;
    var sec = el("section", "ai-set__section");
    sec.setAttribute("aria-labelledby", "sync-title");
    var h = el("h2", "ai-set__section-title", "Sync across devices");
    h.id = "sync-title";
    sec.appendChild(h);
    sec.appendChild(
      el(
        "p",
        "ai-set__lead",
        "Keep your AQspace data in your Google Drive so it follows you to any device. It goes in a hidden folder only AQspace can open; the AQspace server never keeps a copy."
      )
    );
    var card = el("div", "ai-set__card");
    var line = el("p", "ai-row__status", "");
    line.setAttribute("role", "status");
    line.setAttribute("aria-live", "polite");
    var row = el("div", "modal__row");

    var keysOpt = option(
      "sync-keys",
      "Also sync my AI keys",
      "Off: your Gemini, Groq and NVIDIA keys stay only on this device, and you paste them again on a new device. On: they come back automatically on every device where you sign in.",
      "Your keys are then saved in your Google Drive. Anyone who gets into your Google account could use them."
    );
    var keysRow = keysOpt.row;
    var keysBox = keysOpt.box;
    keysBox.addEventListener("change", function () {
      S.setIncludeKeys(keysBox.checked);
    });

    card.appendChild(line);
    card.appendChild(row);
    card.appendChild(keysRow);
    sec.appendChild(card);

    function paint(s) {
      line.textContent = statusText(s);
      keysBox.checked = s.includeKeys;
      keysRow.hidden = !s.enabled;
      var busy = s.phase === "syncing";
      row.textContent = "";
      if (!s.enabled) {
        var on = btn("Turn on sync", "btn btn--white btn--sm");
        on.addEventListener("click", function () {
          S.enable();
        });
        row.appendChild(on);
        return;
      }
      if (s.phase === "paused") {
        var re = btn("Reconnect", "btn btn--white btn--sm");
        re.addEventListener("click", function () {
          S.reconnect();
        });
        row.appendChild(re);
      } else {
        var now = btn(busy ? "Syncing…" : "Sync now", "btn btn--white btn--sm");
        now.disabled = busy;
        now.addEventListener("click", function () {
          S.sync();
        });
        row.appendChild(now);
      }
      var off = btn("Disconnect Google Drive", "btn btn--danger btn--sm");
      off.addEventListener("click", function () {
        AQ.dialog.confirm(
          {
            title: "Disconnect Google Drive?",
            message:
              "This device stops syncing and AQspace loses access to its Drive folder. Your data stays in this browser, and the copy in your Drive stays there until you turn sync on again.",
            confirmLabel: "Disconnect",
            danger: true,
            opener: off
          },
          function () {
            S.disconnect();
          }
        );
      });
      row.appendChild(off);
    }

    var stop = S.subscribe(function (s) {
      if (!sec.isConnected) {
        stop(); // the Settings page was left
        return;
      }
      paint(s);
    });
    paint(S.status());
    return sec;
  }

  AQ.syncSection = { section: section };
})();
