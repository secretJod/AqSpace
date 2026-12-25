/* =====================================================================================================
   migration.js - one-time move of this account's server data into the browser (AQ.migration)

   What this file does:
     Earlier versions kept playlists, progress, notes and AI keys on the AQspace server. Now they live in
     this browser (core/db.js). When /auth/status says `migration: "pending"`, this file, before the app
     loads:
       1. shows "Moving your data to this browser",
       2. downloads GET /api/v1/migration/export (gzip JSON, never cached),
       3. writes everything into IndexedDB in ONE transaction and reads it back to count what landed,
       4. posts those counts to POST /api/v1/migration/complete; the server deletes its copy only when
          its own counts match (a 409 is retried once),
       5. only then records settings.migration = {state: "done", at, counts}.
     When any step fails nothing is deleted on the server; the app shows a banner (app.js) and the next
     visit tries again. Data that never moves is kept on the server for 90 days after the release.

   Record shapes:
     `normalize` turns server rows (and rows from an "Import my data" file) into the IndexedDB records
     of db.js. It accepts the older server field names (name, duration "m:ss", pos/dur/done) as well as
     the new ones, and drops anything it cannot read.

   How it fits:
     Loaded by index.html after db.js and gzip.js. boot.js calls AQ.migration.run(base, status) after
     AQ.db.open() and before the app scripts, so store.js reads the migrated data on its first load.
     app.js reads AQ.migration.needsBanner(); settings/data-transfer.js uses AQ.migration.normalize.

   Start reading at:
     `run()`, then `toRecords()`.
   ===================================================================================================== */
window.AQ = window.AQ || {};
(function () {
  "use strict";

  var ID_RE = /^[A-Za-z0-9_-]{11}$/;
  var PLAYLIST_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
  var LIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
  var PROVIDER_RE = /^[a-z0-9_-]{1,40}$/;
  var LANG_RE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/;

  var state = "none"; // none | done | failed | skipped (pending on the server but this page cannot hold it)

  // ===== 1. normalising rows into db.js records =====
  function str(x, max) {
    return typeof x === "string" ? x.slice(0, max) : "";
  }
  function iso(x, fallback) {
    if (typeof x === "number" && isFinite(x) && x > 0) return new Date(x).toISOString();
    return typeof x === "string" && !isNaN(Date.parse(x)) ? new Date(x).toISOString() : fallback;
  }
  function ms(x) {
    if (typeof x === "number" && isFinite(x) && x > 0) return x;
    var t = typeof x === "string" ? Date.parse(x) : NaN;
    return isNaN(t) ? 0 : t;
  }
  function seconds(x) {
    if (typeof x === "number" && isFinite(x) && x > 0) return Math.round(x);
    if (typeof x !== "string" || !/^\d+(:\d{1,2}){0,2}$/.test(x.trim())) return 0;
    return x
      .trim()
      .split(":")
      .reduce(function (acc, part) {
        return acc * 60 + Number(part);
      }, 0);
  }
  function language(x) {
    var l = String(x == null ? "" : x)
      .trim()
      .toLowerCase()
      .replace(/_/g, "-");
    return LANG_RE.test(l) ? l : "en";
  }

  /** A server playlist row or a playlists record -> a playlists record (null when unusable). */
  function playlist(raw, idPrefix) {
    if (!raw || typeof raw !== "object") return null;
    var id = String(raw.id == null ? "" : raw.id).toLowerCase();
    if (idPrefix) id = (idPrefix + id).slice(0, 48);
    if (!PLAYLIST_ID_RE.test(id)) return null;
    var title = str(raw.title || raw.name, 60).trim();
    if (!title) return null;
    var now = new Date().toISOString();
    var src = raw.source;
    var listId =
      raw.youtubePlaylistId || (src && typeof src === "object" ? src.listId || src.youtubePlaylistId : "") || "";
    var seen = {};
    var videos = [];
    (Array.isArray(raw.videos) ? raw.videos : []).forEach(function (v) {
      var vid = v && (v.videoId || v.id);
      if (typeof vid !== "string" || !ID_RE.test(vid) || seen[vid]) return;
      seen[vid] = 1;
      videos.push({
        videoId: vid,
        title: str(v.title, 150).trim() || "YouTube video " + vid,
        channel: str(v.channel, 80).trim(),
        durationSec: seconds(v.durationSec != null ? v.durationSec : v.duration),
        position: videos.length,
        added: iso(v.added || v.addedAt, now)
      });
    });
    var rec = {
      id: id,
      title: title,
      description: str(raw.description, 160).trim(),
      source: LIST_ID_RE.test(listId) || src === "youtube" ? "youtube" : "manual",
      videos: videos,
      videoIds: videos.map(function (v) {
        return v.videoId;
      }),
      createdAt: iso(raw.createdAt || raw.created, now),
      updatedAt: iso(raw.updatedAt || raw.updated, now)
    };
    if (LIST_ID_RE.test(listId)) {
      rec.youtubePlaylistId = listId;
      rec.importedAt = iso(raw.importedAt || (src && src.importedAt), rec.createdAt);
    }
    if (raw.smart && typeof raw.smart === "object") rec.smart = raw.smart;
    return rec;
  }

  /** One watch record -> a progress record (null when unusable). */
  function progress(videoId, r) {
    if (!r || typeof r !== "object") return null;
    var id = r.videoId || videoId;
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    var pos = Number(r.positionSec != null ? r.positionSec : r.pos) || 0;
    var dur = Number(r.durationSec != null ? r.durationSec : r.dur) || 0;
    var out = {
      videoId: id,
      positionSec: Math.max(0, pos),
      durationSec: Math.max(0, dur),
      completed: !!(r.completed != null ? r.completed : r.done) && pos >= 1,
      updatedAt: ms(r.updatedAt != null ? r.updatedAt : r.updated) || Date.now()
    };
    // seconds actually played; older records have none and count by position
    var watched = r.watchedSec != null ? r.watchedSec : r.watched;
    if (watched != null) out.watchedSec = Math.max(0, Number(watched) || 0);
    return out;
  }
  /** A map {videoId: record} or a list of records -> progress records. */
  function progressList(raw) {
    var out = [];
    if (Array.isArray(raw))
      raw.forEach(function (r) {
        var p = progress(r && r.videoId, r);
        if (p) out.push(p);
      });
    else if (raw && typeof raw === "object")
      Object.keys(raw).forEach(function (id) {
        var p = progress(id, raw[id]);
        if (p) out.push(p);
      });
    return out;
  }

  /** {videoId, language, notes, ...} -> a notes record (null when unusable). */
  function note(raw, origin) {
    if (!raw || typeof raw !== "object" || !ID_RE.test(String(raw.videoId || ""))) return null;
    var n = raw.notes;
    if (!n || typeof n !== "object" || !Array.isArray(n.sections)) return null;
    var key = typeof raw.cacheKey === "string" && /^[a-f0-9]{64}$/.test(raw.cacheKey) ? raw.cacheKey : null;
    return {
      videoId: raw.videoId,
      language: language(raw.language),
      cacheKey: origin === "migrated" ? null : key,
      formatVersion: raw.formatVersion != null ? String(raw.formatVersion).slice(0, 10) : null,
      notes: n,
      origin: origin || (raw.origin === "cache" && key ? "cache" : raw.origin === "private" ? "private" : "migrated"),
      savedAt: ms(raw.savedAt) || Date.now()
    };
  }

  /** {provider, key, last4?, status?} -> an aiKeys record (null when unusable). */
  function aiKey(raw) {
    if (!raw || typeof raw !== "object" || !PROVIDER_RE.test(String(raw.provider || ""))) return null;
    var key = typeof raw.key === "string" ? raw.key.trim() : "";
    if (!key || key.length > 400) return null;
    return {
      provider: raw.provider,
      key: key,
      last4: key.slice(-4),
      status: raw.status === "failing" ? "failing" : "ok",
      checkedAt: ms(raw.checkedAt) || null,
      updatedAt: ms(raw.updatedAt) || Date.now()
    };
  }

  /** {task: provider} or [{task, provider}] -> {task: provider}. */
  function taskProviders(raw) {
    var out = {};
    var put = function (task, provider) {
      if (/^[a-z]{1,20}$/.test(String(task)) && PROVIDER_RE.test(String(provider || ""))) out[task] = provider;
    };
    if (Array.isArray(raw))
      raw.forEach(function (r) {
        if (r) put(r.task, r.provider);
      });
    else if (raw && typeof raw === "object")
      Object.keys(raw).forEach(function (t) {
        put(t, raw[t]);
      });
    return out;
  }

  /** The server export -> records for every store. Smart runs are attached to their playlist. */
  function toRecords(data) {
    var byServerId = {};
    var playlists = [];
    (Array.isArray(data.playlists) ? data.playlists : []).forEach(function (p) {
      var rec = playlist(p, "s");
      if (rec) {
        playlists.push(rec);
        byServerId[String(p.id)] = rec;
      }
    });
    (Array.isArray(data.smartRuns) ? data.smartRuns : []).forEach(function (run) {
      var rec = run && byServerId[String(run.playlistId)];
      var result = run && (run.result || run.order || run.groups) ? run.result || null : null;
      if (!rec || !result || typeof result !== "object") return;
      rec.smart = {
        order: Array.isArray(result.order) ? result.order : rec.videoIds.slice(),
        groups: Array.isArray(result.groups) ? result.groups : null,
        result: result,
        provider: str(run.provider, 40),
        model: str(run.model, 80),
        sig: "",
        createdAt: iso(run.createdAt || run.generatedAt, new Date().toISOString())
      };
    });
    var notes = [];
    (Array.isArray(data.notes) ? data.notes : []).forEach(function (n) {
      var rec = note(n, "migrated");
      if (rec) notes.push(rec);
    });
    var aiKeys = [];
    (Array.isArray(data.aiKeys) ? data.aiKeys : []).forEach(function (k) {
      var rec = aiKey(k);
      if (rec) aiKeys.push(rec);
    });
    var settings = [];
    var tasks = taskProviders(data.taskProviders);
    if (Object.keys(tasks).length) settings.push({ name: "taskProviders", value: tasks });
    return {
      playlists: playlists,
      progress: progressList(data.progress),
      notes: notes,
      aiKeys: aiKeys,
      settings: settings
    };
  }

  // ===== 2. the screen =====
  var screen = null;
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function showScreen() {
    screen = el("div", "authscreen");
    screen.dataset.kind = "migration";
    var card = el("section", "authcard");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "mig-title");
    var brand = el("div", "authcard__brand");
    var mark = el("span", "logo__mark", "AQ");
    mark.setAttribute("aria-hidden", "true");
    brand.appendChild(mark);
    brand.appendChild(el("span", "authcard__name", "AQspace"));
    card.appendChild(brand);
    var title = el("h1", "authcard__title", "Moving your data to this browser");
    title.id = "mig-title";
    card.appendChild(title);
    card.appendChild(
      el(
        "p",
        "authcard__desc",
        "Your playlists, progress, notes and AI keys now live in this browser instead of on the AQspace server. This happens once and takes a few seconds."
      )
    );
    var line = el("p", "authcard__desc", "Downloading your data…");
    line.setAttribute("role", "status");
    line.setAttribute("aria-live", "polite");
    card.appendChild(line);
    screen.appendChild(card);
    document.body.appendChild(screen);
    return line;
  }
  function hideScreen() {
    if (screen && screen.parentNode) screen.parentNode.removeChild(screen);
    screen = null;
  }

  // ===== 3. the flow =====
  function post(base, counts) {
    return fetch(base + "/api/v1/migration/complete", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ counts: counts })
    }).then(function (res) {
      return res.status;
    });
  }

  /* Read back every key that was written: the counts say what really landed in this browser. */
  function countLanded(recs) {
    var kp = { playlists: "id", progress: "videoId", aiKeys: "provider" };
    var counts = { playlists: 0, progress: 0, notes: 0, aiKeys: 0 };
    var checks = [];
    Object.keys(counts).forEach(function (s) {
      recs[s].forEach(function (r) {
        var key = s === "notes" ? [r.videoId, r.language] : r[kp[s]];
        checks.push(
          AQ.db.get(s, key).then(function (got) {
            if (got) counts[s]++;
          })
        );
      });
    });
    return Promise.all(checks).then(function () {
      return counts;
    });
  }

  /**
   * Move this account's server data into the browser when the server says some is still there.
   * Never rejects: on any failure the server keeps its copy and the state becomes "failed".
   * @param {string|null} base The API base URL from boot.js (null: no server, nothing to do).
   * @param {object|null} status The /auth/status reply (`migration: "pending" | "none"`).
   * @returns {Promise<string>} "none" | "done" | "failed" | "skipped".
   */
  function run(base, status) {
    if (base === null || !status || status.migration !== "pending") return Promise.resolve((state = "none"));
    if (!AQ.db.available()) return Promise.resolve((state = "skipped")); // memory only: the data would be lost
    var line = null;
    var recs = null;
    return AQ.db
      .setting("migration")
      .then(function (m) {
        if (m && m.state === "done") return "done-before"; // finished here earlier; the server catches up
        line = showScreen();
        return fetch(base + "/api/v1/migration/export", { cache: "no-store" }).then(function (res) {
          if (res.status !== 200) throw new Error("export " + res.status);
          return AQ.gzip.readJson(res);
        });
      })
      .then(function (data) {
        if (data === "done-before") return "done";
        if (!data || data.version !== 1) throw new Error("unknown export");
        var me = status.user && status.user.id != null ? String(status.user.id) : null;
        if (me !== null && data.userId != null && String(data.userId) !== me) throw new Error("wrong account");
        recs = toRecords(data);
        line.textContent = "Saving in this browser…";
        return AQ.db
          .writeAll(recs)
          .then(function () {
            return countLanded(recs);
          })
          .then(function (counts) {
            line.textContent = "Checking with the server…";
            return post(base, counts)
              .then(function (code) {
                return code === 409 ? post(base, counts) : code;
              })
              .then(function (code) {
                if (code !== 200) throw new Error("complete " + code);
                return AQ.db.setSetting("migration", { state: "done", at: new Date().toISOString(), counts: counts });
              });
          })
          .then(function () {
            return "done";
          });
      })
      .then(
        function (s) {
          hideScreen();
          return (state = s);
        },
        function (err) {
          hideScreen();
          if (window.console) console.error("[AQ] moving your data failed: " + (err && err.message));
          if (AQ.db.isQuotaError(err)) state = "failed-quota";
          else state = "failed";
          return state;
        }
      );
  }

  AQ.migration = {
    run: run,
    /** @returns {string} The outcome of run(): none | done | failed | failed-quota | skipped. */
    state: function () {
      return state;
    },
    /** @returns {boolean} True while some of this account's data is still on the server only. */
    needsBanner: function () {
      return state === "failed" || state === "failed-quota" || state === "skipped";
    },
    normalize: {
      playlist: playlist,
      progress: progress,
      progressList: progressList,
      note: note,
      aiKey: aiKey,
      taskProviders: taskProviders,
      language: language
    }
  };
})();
