/* =====================================================================================================
   data-transfer.js - "Your data" on the Settings page: export and import a file (AQ.dataTransfer)

   What this file does:
     Playlists, progress, notes and AI keys live only in this browser, so moving to another browser or
     device is done with a file:
       Export my data   downloads aqspace-data-<date>.json with everything in this account's database
                        (AI keys only when the user ticks the box: the file then holds secrets)
       Import my data   reads such a file, shows what it holds, and writes it in one transaction;
                        records with the same id are replaced, everything else is kept
       Remove from this browser   deletes this account's database here (other browsers keep theirs)

   How it fits:
     Loaded by boot.js before settings-view.js, which calls `AQ.dataTransfer.section()` and appends it.
     Uses AQ.db (reads and writes), AQ.migration.normalize (the same checks as the server migration),
     AQ.dialog (confirm boxes) and AQ.util.el. After an import or removal the page reloads, so every
     feature starts again from the new data.

   Security:
     The file is untrusted input: every record is normalised and checked before it is written, and all
     text is shown with textContent.

   Start reading at:
     `section()`, then `importFile()`.
   ===================================================================================================== */
(function () {
  "use strict";
  var AQ = (window.AQ = window.AQ || {});
  var el = AQ.util.el;

  var SCHEMA = "aqspace.user-data";
  var MAX_BYTES = 200 * 1024 * 1024;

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
  function plural(n, one, many) {
    return n + " " + (n === 1 ? one : many);
  }

  // ===== 1. export =====
  function exportData(includeKeys) {
    return AQ.db.exportAll().then(function (all) {
      return {
        schema: SCHEMA,
        version: 1,
        exportedAt: new Date().toISOString(),
        playlists: all.playlists,
        progress: all.progress,
        notes: all.notes,
        aiKeys: includeKeys
          ? all.aiKeys.map(function (k) {
              return { provider: k.provider, key: k.key, last4: k.last4, status: k.status };
            })
          : [],
        settings: all.settings.filter(function (s) {
          return s.name === "taskProviders";
        })
      };
    });
  }
  function download(obj) {
    var blob = new Blob([JSON.stringify(obj)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "aqspace-data-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 10000);
  }

  // ===== 2. import =====
  /** A parsed file -> records for every store; throws a readable Error when it is not an AQspace file. */
  function toRecords(data) {
    if (!data || data.schema !== SCHEMA || data.version !== 1) throw new Error("This is not an AQspace data file.");
    var N = AQ.migration.normalize;
    var keep = function (list, fn) {
      var out = [];
      (Array.isArray(list) ? list : []).forEach(function (r) {
        var rec = fn(r);
        if (rec) out.push(rec);
      });
      return out;
    };
    var settings = [];
    (Array.isArray(data.settings) ? data.settings : []).forEach(function (s) {
      if (s && s.name === "taskProviders") {
        var v = N.taskProviders(s.value);
        if (Object.keys(v).length) settings.push({ name: "taskProviders", value: v });
      }
    });
    return {
      playlists: keep(data.playlists, function (p) {
        return N.playlist(p, "");
      }),
      progress: N.progressList(data.progress),
      notes: keep(data.notes, function (n) {
        return N.note(n);
      }),
      aiKeys: keep(data.aiKeys, N.aiKey),
      settings: settings
    };
  }
  function importFile(file, status, opener) {
    if (!file) return;
    if (file.size > MAX_BYTES) {
      status.textContent = "That file is too large to be an AQspace data file.";
      return;
    }
    status.textContent = "Reading the file…";
    file
      .text()
      .then(function (text) {
        return toRecords(JSON.parse(text));
      })
      .then(
        function (recs) {
          status.textContent = "";
          var what = [
            plural(recs.playlists.length, "playlist", "playlists"),
            plural(recs.progress.length, "progress record", "progress records"),
            plural(recs.notes.length, "set of notes", "sets of notes"),
            plural(recs.aiKeys.length, "AI key", "AI keys")
          ].join(", ");
          AQ.dialog.confirm(
            {
              title: "Import this data?",
              message:
                "The file holds " +
                what +
                ". Items with the same id in this browser are replaced; everything else is kept.",
              confirmLabel: "Import",
              opener: opener
            },
            function () {
              status.textContent = "Importing…";
              AQ.db.writeAll(recs).then(
                function () {
                  status.textContent = "Imported. Reloading…";
                  setTimeout(function () {
                    location.reload();
                  }, 400);
                },
                function (err) {
                  status.textContent = AQ.db.isQuotaError(err)
                    ? "This browser's storage is full, so nothing was imported. Free some space and try again."
                    : "This browser could not save the data, so nothing was imported.";
                }
              );
            }
          );
        },
        function (err) {
          status.textContent =
            err && err.message === "This is not an AQspace data file."
              ? err.message
              : "That file could not be read as an AQspace data file.";
        }
      );
  }

  // ===== 3. the section =====
  /**
   * Build the "Your data" section of the Settings page.
   * @returns {HTMLElement} A <section> to append to the page.
   */
  function section() {
    var sec = el("section", "ai-set__section");
    sec.setAttribute("aria-labelledby", "data-title");
    var h = el("h2", "ai-set__section-title", "Your data");
    h.id = "data-title";
    sec.appendChild(h);
    sec.appendChild(
      el(
        "p",
        "ai-set__lead",
        AQ.db.available()
          ? "Your playlists, progress, notes and AI keys are kept in this browser, not on the AQspace server. To use them in another browser, export them here and import the file there."
          : "This browser is not keeping your data (private window or blocked site data), so changes are lost when you close the tab."
      )
    );
    var card = el("div", "ai-set__card");

    var keysOpt = option(
      "data-keys",
      "Include my AI keys in the export file",
      "Off: the file has your playlists, progress and notes only, and is safe to keep or share. On: your keys are added so a new browser is ready to use straight away.",
      "The keys are written in plain text. Keep the file private and delete it after importing."
    );
    var keysRow = keysOpt.row;
    var keysBox = keysOpt.box;

    var row = el("div", "modal__row");
    var exp = btn("Export my data", "btn btn--white btn--sm");
    var imp = btn("Import my data");
    var pick = el("input");
    pick.type = "file";
    pick.accept = "application/json,.json";
    pick.hidden = true;
    var forget = btn("Remove from this browser", "btn btn--danger btn--sm");
    row.appendChild(exp);
    row.appendChild(imp);
    row.appendChild(forget);

    var status = el("p", "ai-row__status", "");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    card.appendChild(keysRow);
    card.appendChild(row);
    card.appendChild(pick);
    card.appendChild(status);
    sec.appendChild(card);

    exp.addEventListener("click", function () {
      status.textContent = "Preparing the file…";
      exportData(keysBox.checked).then(
        function (obj) {
          download(obj);
          status.textContent = "Exported " + plural(obj.playlists.length, "playlist", "playlists") + ".";
        },
        function () {
          status.textContent = "This browser could not read its saved data.";
        }
      );
    });
    imp.addEventListener("click", function () {
      pick.value = "";
      pick.click();
    });
    pick.addEventListener("change", function () {
      importFile(pick.files && pick.files[0], status, imp);
    });
    forget.addEventListener("click", function () {
      AQ.dialog.confirm(
        {
          title: "Remove your data from this browser?",
          message:
            "Your playlists, progress, notes and AI keys are deleted from this browser. They are not on the server, so export them first if you want to keep them.",
          confirmLabel: "Remove",
          danger: true,
          opener: forget
        },
        function () {
          AQ.db.forget().then(
            function () {
              location.reload();
            },
            function () {
              status.textContent = "This browser could not remove the data. Close other AQspace tabs and try again.";
            }
          );
        }
      );
    });
    return sec;
  }

  AQ.dataTransfer = { section: section, toRecords: toRecords };
})();
