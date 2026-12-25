/* =====================================================================================================
   store.js - the data store (AQ.store)

   What this file does:
     Holds all playlists, their videos and the watch progress of each video. It keeps everything in this
     account's IndexedDB database (AQ.db, core/db.js) and tells the screens when something changed. No DOM
     code here. Every function stays synchronous: memory is the source of truth while the page is open and
     each change is written to IndexedDB in the background.

   How it fits:
     Loaded by boot.js right after util.js (needs AQ.util and AQ.db), once the account's database is open and
     its playlists and progress were preloaded. Screens READ with `AQ.store.all()` / `get(id)` and WRITE
     with `create`, `addVideo`, `moveVideo`, ... Every write calls `changed()`, which saves and then calls
     the functions registered with `AQ.store.subscribe(fn)` (app.js re-renders the screen there).
     Nothing is sent to the server: the server no longer keeps playlists or progress.

   Data model in memory:
     Playlist = { id, name, description, created, updated, videos: [Video], smart?,
                  source?: { type:"youtube", listId, url, importedAt } }
     Video    = { id (11-char YouTube id), title, channel, duration ("m:ss" | "h:mm:ss" | ""), added }
     Dates are ISO strings. Playlist ids match PLAYLIST_ID_RE (used in the #/playlist/<id> route).
     `toRecord()` / `fromRecord()` convert to and from the IndexedDB records described in core/db.js.

   Storage:
     Everything read from IndexedDB is sanitised first, because another tab, an import file or an older
     build may have written it. Playlists and progress that older versions kept in localStorage
     (`aq.playlists.v1`, `aq.watch.v1`) are moved into IndexedDB once. If a write fails, the app keeps
     working in memory and AQ.store.storageOk() turns false (app.js then shows a warning banner).

   Start reading at:
     `load()` and the "playlist CRUD" section. Next file: core/api.js.
   ===================================================================================================== */
(function () {
  "use strict";

  var PLAYLIST_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
  var LIMITS = { name: 60, description: 160, title: 150, channel: 80 };
  var ID_RE = AQ.util.ID_RE;

  var playlists = [];
  var storageOk = true;
  var listeners = [];

  // ===== 1. sanitising whatever comes out of storage =====
  function str(x, max) {
    return typeof x === "string" ? x.slice(0, max) : "";
  }
  function isoOr(x, fallback) {
    return typeof x === "string" && !isNaN(Date.parse(x)) ? x : fallback;
  }

  function cleanVideo(v) {
    if (!v || typeof v.id !== "string" || !ID_RE.test(v.id)) return null;
    var dur = AQ.util.normDuration(v.duration);
    return {
      id: v.id,
      title: str(v.title, LIMITS.title).trim() || "YouTube video " + v.id,
      channel: str(v.channel, LIMITS.channel).trim(),
      duration: dur,
      added: isoOr(v.added, new Date().toISOString())
    };
  }
  /* optional provenance of an imported playlist: { type:"youtube", listId, url, importedAt }.
     The url is rebuilt from the validated listId, so a tampered value can never become a link target. */
  var LIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
  function cleanSource(s) {
    if (
      !s ||
      typeof s !== "object" ||
      s.type !== "youtube" ||
      typeof s.listId !== "string" ||
      !LIST_ID_RE.test(s.listId)
    )
      return null;
    return {
      type: "youtube",
      listId: s.listId,
      url: "https://www.youtube.com/playlist?list=" + s.listId,
      importedAt: isoOr(s.importedAt, new Date().toISOString())
    };
  }
  function cleanPlaylists(arr) {
    if (!Array.isArray(arr)) return [];
    var seenIds = {},
      out = [];
    arr.forEach(function (p) {
      if (!p || typeof p.id !== "string" || !PLAYLIST_ID_RE.test(p.id) || seenIds[p.id]) return;
      var name = str(p.name, LIMITS.name).trim();
      if (!name) return;
      var seenVid = {},
        vids = [];
      (Array.isArray(p.videos) ? p.videos : []).forEach(function (raw) {
        var v = cleanVideo(raw);
        if (v && !seenVid[v.id]) {
          seenVid[v.id] = 1;
          vids.push(v);
        }
      });
      var now = new Date().toISOString();
      seenIds[p.id] = 1;
      var clean = {
        id: p.id,
        name: name,
        description: str(p.description, LIMITS.description).trim(),
        created: isoOr(p.created, now),
        updated: isoOr(p.updated, now),
        videos: vids
      };
      var src = cleanSource(p.source);
      if (src) clean.source = src;
      if (p.smart && typeof p.smart === "object") clean.smart = p.smart;
      out.push(clean);
    });
    return out;
  }

  // ===== 2. persistence (IndexedDB records <-> memory) =====
  var OLD_KEY = "aq.playlists.v1"; // where older versions kept playlists (localStorage)
  var quotaFull = false;

  /** Memory playlist -> playlists record (core/db.js). */
  function toRecord(p, order) {
    var rec = {
      id: p.id,
      title: p.name,
      description: p.description,
      source: p.source ? "youtube" : "manual",
      videos: p.videos.map(function (v, i) {
        return {
          videoId: v.id,
          title: v.title,
          channel: v.channel,
          durationSec: AQ.util.parseDuration(v.duration) || 0,
          position: i,
          added: v.added
        };
      }),
      videoIds: p.videos.map(function (v) {
        return v.id;
      }),
      order: order,
      createdAt: p.created,
      updatedAt: p.updated
    };
    if (p.source) {
      rec.youtubePlaylistId = p.source.listId;
      rec.importedAt = p.source.importedAt;
    }
    if (p.smart) rec.smart = p.smart;
    return rec;
  }
  /** playlists record -> the raw memory shape (cleaned afterwards by cleanPlaylists). */
  function fromRecord(r) {
    if (!r || typeof r !== "object") return null;
    var videos = (Array.isArray(r.videos) ? r.videos.slice() : []).sort(function (a, b) {
      return (Number(a && a.position) || 0) - (Number(b && b.position) || 0);
    });
    var out = {
      id: r.id,
      name: r.title,
      description: r.description,
      created: r.createdAt,
      updated: r.updatedAt,
      videos: videos.map(function (v) {
        return {
          id: v && v.videoId,
          title: v && v.title,
          channel: v && v.channel,
          duration: v && v.durationSec ? clock(v.durationSec) : "",
          added: v && v.added
        };
      })
    };
    if (r.youtubePlaylistId) out.source = { type: "youtube", listId: r.youtubePlaylistId, importedAt: r.importedAt };
    if (r.smart) out.smart = r.smart;
    return out;
  }
  /* IndexedDB hands records back sorted by id, so each record keeps its list position in `order`. */
  function fromRecords(rows) {
    var sorted = rows.slice().sort(function (a, b) {
      var oa = typeof a.order === "number" ? a.order : 1e9,
        ob = typeof b.order === "number" ? b.order : 1e9;
      return oa - ob || String(a.createdAt).localeCompare(String(b.createdAt));
    });
    return cleanPlaylists(sorted.map(fromRecord));
  }

  function load() {
    playlists = fromRecords(AQ.db.initial("playlists"));
    storageOk = AQ.db.available() || AQ.db.name() === null;
    if (playlists.length) return;
    // Playlists an older version kept in localStorage move into IndexedDB once.
    var raw;
    try {
      raw = AQ.storage.get(OLD_KEY);
    } catch {
      raw = null;
    }
    if (raw == null) return;
    try {
      playlists = cleanPlaylists(JSON.parse(raw));
    } catch {
      playlists = [];
    }
    persist().then(function (ok) {
      if (!ok) return;
      try {
        AQ.storage.remove(OLD_KEY);
      } catch {
        /* storage blocked */
      }
    });
  }
  /* Saves every playlist in one transaction (they are small), which also drops deleted ones.
     Saves run one after the other, so an older snapshot can never overwrite a newer one. */
  var saving = Promise.resolve(true);
  function persist() {
    var recs = playlists.map(toRecord);
    saving = saving.then(function () {
      return AQ.db.replace("playlists", recs).then(
        function () {
          if (!storageOk) {
            storageOk = true;
            emit();
          }
          return true;
        },
        function (err) {
          storageOk = false;
          quotaFull = AQ.db.isQuotaError(err);
          emit();
          return false;
        }
      );
    });
    return saving;
  }
  // Called after every write: save, then tell every subscriber (app.js re-renders the screen).
  function changed() {
    persist();
    emit();
  }

  // another tab of this account changed the data: read it again and tell the UI
  AQ.db.onChange(function (stores, fromOtherTab) {
    if (!fromOtherTab) return;
    if (stores.indexOf("playlists") >= 0)
      AQ.db.getAll("playlists").then(function (rows) {
        playlists = fromRecords(rows);
        emit();
      });
    if (stores.indexOf("progress") >= 0)
      AQ.db.getAll("progress").then(function (rows) {
        watch = watchFromRecords(rows);
        emit();
      });
  });

  // ===== 3. queries =====
  /**
   * @returns {Array<object>} Every playlist, in display order. Treat it as read-only: change data through the
   *   write functions so the change is saved and shown.
   */
  function all() {
    return playlists;
  }
  /**
   * @param {string} id Playlist id.
   * @returns {object|null} The playlist, or null when there is none with that id.
   */
  function get(id) {
    for (var i = 0; i < playlists.length; i++) if (playlists[i].id === id) return playlists[i];
    return null;
  }
  /**
   * Case-insensitive check for a playlist name already in use.
   * @param {string} name
   * @param {string} [exceptId] A playlist to ignore (the one being renamed).
   * @returns {boolean}
   */
  function nameTaken(name, exceptId) {
    var n = String(name).trim().toLowerCase();
    return playlists.some(function (p) {
      return p.id !== exceptId && p.name.toLowerCase() === n;
    });
  }
  /**
   * @param {object} p A playlist.
   * @param {string} vid A video id.
   * @returns {number} The video's index in the playlist, or -1.
   */
  function indexOfVideo(p, vid) {
    for (var i = 0; i < p.videos.length; i++) if (p.videos[i].id === vid) return i;
    return -1;
  }

  // ===== 4. playlist CRUD =====
  /* A random UUID (lowercase, so it matches PLAYLIST_ID_RE); a name slug only where randomUUID is missing
     (plain-http pages that are not localhost). */
  function newId(name) {
    if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    var base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 30) || "playlist";
    var id = base,
      n = 1;
    while (get(id)) {
      n++;
      id = base + "-" + n;
    }
    return id;
  }
  /**
   * Create an empty playlist.
   * @param {string} name Up to LIMITS.name characters, unique (case-insensitive).
   * @param {string} [description] Trimmed to LIMITS.description characters.
   * @returns {object|null} The new playlist, or null when the name is empty, too long or taken.
   */
  function create(name, description) {
    name = String(name || "").trim();
    if (!name || name.length > LIMITS.name || nameTaken(name)) return null;
    var now = new Date().toISOString();
    var p = {
      id: newId(name),
      name: name,
      description: String(description || "")
        .trim()
        .slice(0, LIMITS.description),
      created: now,
      updated: now,
      videos: []
    };
    playlists.push(p);
    changed();
    return p;
  }
  /**
   * Create a playlist with all its videos in one write (used by the YouTube import).
   * Invalid and duplicate videos are skipped.
   * @param {string} name Up to LIMITS.name characters, unique (case-insensitive).
   * @param {string} [description]
   * @param {Array<object>} videos Raw video objects; each is cleaned like data from storage.
   * @param {{type: "youtube", listId: string}} [source] Recorded as playlist.source when valid.
   * @returns {{playlist: object, added: number, skipped: number}|null} null when the name is empty, too long or taken.
   */
  function createWithVideos(name, description, videos, source) {
    name = String(name || "").trim();
    if (!name || name.length > LIMITS.name || nameTaken(name)) return null;
    var now = new Date().toISOString(),
      seen = {},
      vids = [],
      skipped = 0;
    (Array.isArray(videos) ? videos : []).forEach(function (raw) {
      var v = cleanVideo(raw);
      if (!v || seen[v.id]) {
        skipped++;
        return;
      }
      seen[v.id] = 1;
      vids.push(v);
    });
    var p = {
      id: newId(name),
      name: name,
      description: String(description || "")
        .trim()
        .slice(0, LIMITS.description),
      created: now,
      updated: now,
      videos: vids
    };
    var src = cleanSource(source);
    if (src) p.source = src;
    playlists.push(p);
    changed();
    return { playlist: p, added: vids.length, skipped: skipped };
  }
  /**
   * Rename a playlist and change its description.
   * @param {string} id
   * @param {string} name
   * @param {string} [description]
   * @returns {boolean} False when the playlist is unknown or the name is empty, too long or taken.
   */
  function update(id, name, description) {
    var p = get(id);
    name = String(name || "").trim();
    if (!p || !name || name.length > LIMITS.name || nameTaken(name, id)) return false;
    p.name = name;
    p.description = String(description || "")
      .trim()
      .slice(0, LIMITS.description);
    p.updated = new Date().toISOString();
    changed();
    return true;
  }
  /**
   * Delete a playlist.
   * @param {string} id
   * @returns {boolean} False when there is no such playlist.
   */
  function remove(id) {
    var i = playlists.indexOf(get(id));
    if (i < 0) return false;
    playlists.splice(i, 1);
    changed();
    return true;
  }

  // ===== 5. videos =====
  function touch(p) {
    p.updated = new Date().toISOString();
  }
  /**
   * Add one video to a playlist.
   * @param {string} pid Playlist id.
   * @param {object} data Raw video ({id, title, channel, duration}); cleaned before it is stored.
   * @param {number} [atIndex] Insert position; appended when omitted.
   * @returns {object|null} The stored video, or null (invalid id, duplicate in this playlist, unknown playlist).
   */
  function addVideo(pid, data, atIndex) {
    var p = get(pid),
      v = cleanVideo(data);
    if (!p || !v || indexOfVideo(p, v.id) >= 0) return null;
    var i = typeof atIndex === "number" ? Math.max(0, Math.min(atIndex, p.videos.length)) : p.videos.length;
    p.videos.splice(i, 0, v);
    touch(p);
    changed();
    return v;
  }
  /**
   * Remove a video from a playlist.
   * @param {string} pid Playlist id.
   * @param {string} vid Video id.
   * @returns {boolean} False when the playlist or video is unknown.
   */
  function removeVideo(pid, vid) {
    var p = get(pid);
    if (!p) return false;
    var i = indexOfVideo(p, vid);
    if (i < 0) return false;
    p.videos.splice(i, 1);
    touch(p);
    changed();
    return true;
  }
  /**
   * Edit a video's title, channel or duration (fields left null keep their value).
   * @param {string} pid Playlist id.
   * @param {string} vid Video id.
   * @param {{title?: string, channel?: string, duration?: string}} patch
   * @returns {boolean} False when the playlist or video is unknown.
   */
  function updateVideo(pid, vid, patch) {
    var p = get(pid);
    if (!p) return false;
    var i = indexOfVideo(p, vid);
    if (i < 0) return false;
    var cur = p.videos[i];
    var next = cleanVideo({
      id: cur.id,
      title: patch.title != null ? patch.title : cur.title,
      channel: patch.channel != null ? patch.channel : cur.channel,
      duration: patch.duration != null ? patch.duration : cur.duration,
      added: cur.added
    });
    p.videos[i] = next;
    touch(p);
    changed();
    return true;
  }
  /**
   * Move a video to another position in its playlist.
   * @param {string} pid Playlist id.
   * @param {number} from Current index.
   * @param {number} to New index.
   * @returns {boolean} False when nothing moved (unknown playlist, same or out-of-range index).
   */
  function moveVideo(pid, from, to) {
    var p = get(pid);
    if (!p) return false;
    if (from === to || from < 0 || to < 0 || from >= p.videos.length || to >= p.videos.length) return false;
    p.videos.splice(to, 0, p.videos.splice(from, 1)[0]);
    touch(p);
    changed();
    return true;
  }

  /**
   * Register a function called after every change (local writes, other tabs, an import).
   * @param {function(): void} fn
   */
  function subscribe(fn) {
    listeners.push(fn);
  }

  /* ----- watch progress per video -----
     In memory: { videoId: { pos, dur, done, watched?, updated } } (seconds; updated in ms). `pos` is where
     playback stopped (for Resume); `watched` is the time actually played (core/watch-time.js), so seeking
     ahead does not count as watching. done = 95% watched. Records from before `watched` existed have none
     and keep counting by position.
     In IndexedDB: progress records { videoId, positionSec, durationSec, completed, watchedSec?, updatedAt }.
     Memory is the source of truth and storage failures are swallowed, so playback never breaks because
     storage is full or blocked. Progress is time-based: watched seconds / total seconds. */
  var OLD_WATCH_KEY = "aq.watch.v1",
    OLDER_WATCHED_KEY = "aq.watched.v1";
  var WT = AQ.watchTime;
  var watch = {};

  function num(x) {
    x = +x;
    return isFinite(x) && x > 0 ? x : 0;
  }
  function cleanWatch(obj) {
    var out = {};
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
    Object.keys(obj).forEach(function (id) {
      var r = obj[id];
      if (!ID_RE.test(id) || !r || typeof r !== "object") return;
      var pos = num(r.pos);
      // "done" without any real position is a legacy "opened once" record, not a finished video
      out[id] = { pos: pos, dur: num(r.dur), done: !!r.done && pos >= 1, updated: num(r.updated) || Date.now() };
      if (r.watched != null) out[id].watched = num(r.watched);
    });
    return out;
  }
  function watchFromRecords(rows) {
    var obj = {};
    rows.forEach(function (r) {
      if (r && typeof r.videoId === "string")
        obj[r.videoId] = {
          pos: r.positionSec,
          dur: r.durationSec,
          done: r.completed,
          watched: r.watchedSec,
          updated: r.updatedAt
        };
    });
    return cleanWatch(obj);
  }
  function watchRecord(id, r) {
    r = r || watch[id];
    var rec = { videoId: id, positionSec: r.pos, durationSec: r.dur, completed: r.done, updatedAt: r.updated };
    if (r.watched != null) rec.watchedSec = r.watched;
    return rec;
  }
  function persistWatch(ids) {
    var recs = ids
      .filter(function (id) {
        return watch[id];
      })
      .map(function (id) {
        return watchRecord(id);
      });
    if (!recs.length) return;
    AQ.db.put("progress", recs).catch(function () {
      /* storage blocked or full: progress stays in memory */
    });
  }
  (function loadWatch() {
    watch = watchFromRecords(AQ.db.initial("progress"));
    var old;
    try {
      old = AQ.storage.get(OLD_WATCH_KEY);
      AQ.storage.remove(OLDER_WATCHED_KEY); // only ever meant "opened once": dropped, not treated as finished
    } catch {
      old = null;
    }
    if (old == null) return;
    // progress an older version kept in localStorage moves into IndexedDB once (the newer record wins)
    var legacy = {};
    try {
      legacy = cleanWatch(JSON.parse(old));
    } catch {
      legacy = {};
    }
    var moved = [];
    Object.keys(legacy).forEach(function (id) {
      if (!watch[id] || legacy[id].updated > watch[id].updated) {
        watch[id] = legacy[id];
        moved.push(id);
      }
    });
    var write = moved.length
      ? AQ.db.put(
          "progress",
          moved.map(function (id) {
            return watchRecord(id);
          })
        )
      : Promise.resolve();
    write.then(
      function () {
        try {
          AQ.storage.remove(OLD_WATCH_KEY);
        } catch {
          /* storage blocked */
        }
      },
      function () {
        /* kept in localStorage for the next try */
      }
    );
  })();

  function emit() {
    listeners.slice().forEach(function (fn) {
      try {
        fn();
      } catch {
        /* keep going */
      }
    });
  }

  /** Listed duration (seconds) of a video id in any playlist, 0 if unknown. */
  function listedDur(id) {
    for (var i = 0; i < playlists.length; i++) {
      var k = indexOfVideo(playlists[i], id);
      if (k >= 0) {
        var s = AQ.util.parseDuration(playlists[i].videos[k].duration);
        if (s) return s;
      }
    }
    return 0;
  }
  /**
   * Best known duration of a video in seconds: listed in any playlist, or reported by the player earlier.
   * Lets a newly added video show its length straight away when it was seen before.
   * @param {string} id Video id.
   * @returns {number} 0 when unknown.
   */
  function knownDuration(id) {
    return listedDur(id) || (watch[id] && Math.round(num(watch[id].dur))) || 0;
  }
  /**
   * Format seconds as a clock: "4:05" or "1:02:03".
   * @param {number} sec
   * @returns {string}
   */
  function clock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600),
      m = Math.floor((sec % 3600) / 60),
      s = sec % 60;
    return h ? h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s : m + ":" + (s < 10 ? "0" : "") + s;
  }
  /**
   * Watch progress of one video.
   * @param {string} id Video id.
   * @param {number} [durHint] Duration in seconds to use when none was recorded; otherwise the listed duration is used.
   * @returns {{pos: number, dur: number, done: boolean, watched: number, pct: number,
   *   state: "new"|"partial"|"done", updated: number}} `pos` is the resume position, `watched` the seconds
   *   actually played; `pct` is watched / duration (0-100) and only reaches 100 when the video is finished.
   */
  function watchInfo(id, durHint) {
    var r = watch[id],
      dur = (r && r.dur) || num(durHint) || listedDur(id),
      pos = r ? r.pos : 0,
      done = !!(r && r.done);
    if (dur && pos > dur) pos = dur;
    var watched = done ? dur || WT.watchedOf(r, dur) : WT.watchedOf(r, dur);
    var pct = done ? 100 : dur ? Math.min(99, Math.floor((100 * watched) / dur)) : 0;
    var state = done ? "done" : pos >= 1 || watched >= 1 ? "partial" : "new";
    return {
      pos: done ? dur || pos : pos,
      dur: dur,
      done: done,
      watched: watched,
      pct: pct,
      state: state,
      updated: r ? r.updated : 0
    };
  }
  /**
   * Label for a video row's watch button: "Play", "Resume · 12:34" or "Replay".
   * @param {string} id Video id.
   * @returns {{label: string, icon: string, state: "new"|"partial"|"done", resumeAt: number}} resumeAt in seconds.
   */
  function watchLabel(id) {
    var w = watchInfo(id);
    if (w.state === "done") return { label: "Replay", icon: "play", state: "done", resumeAt: 0 };
    if (w.state === "partial")
      return { label: "Resume · " + clock(w.pos), icon: "play", state: "partial", resumeAt: Math.floor(w.pos) };
    return { label: "Play", icon: "play", state: "new", resumeAt: 0 };
  }
  /**
   * Save playback progress. Forward steps of normal playback add to the watched time; a seek only moves the
   * resume position. A video counts as finished once 95% of it was watched; stopping part-way through a
   * replay makes it "partial" again. Saves silently (the player saves every few seconds, and re-rendering the
   * page each time would be wasteful); pass {notify: true} or call notify() to re-render.
   * @param {string} id Video id (validated; anything else is ignored).
   * @param {{pos?: number, dur?: number, done?: boolean, ended?: boolean}} patch Seconds.
   * @param {{notify?: boolean}} [opts]
   * @returns {object|null} The new watchInfo(id), or null for an invalid id or patch.
   */
  function watchSave(id, patch, opts) {
    if (typeof id !== "string" || !ID_RE.test(id) || !patch) return null;
    watch[id] = WT.advance(watch[id] || null, patch, listedDur(id), Date.now());
    persistWatch([id]);
    if (opts && opts.notify) emit();
    return watchInfo(id);
  }
  /**
   * Record a video's real duration (reported by the player) and fill it in wherever the listing has none.
   * @param {string} id Video id.
   * @param {number} sec Duration in seconds.
   * @param {{notify?: boolean}} [opts] Silent unless notify is set.
   */
  function learnDuration(id, sec, opts) {
    sec = Math.round(num(sec));
    if (!sec || !ID_RE.test(id)) return;
    var r = watch[id] || (watch[id] = { pos: 0, dur: 0, done: false, updated: Date.now() });
    r.dur = sec;
    var touched = false;
    playlists.forEach(function (p) {
      var k = indexOfVideo(p, id);
      if (k >= 0 && !AQ.util.parseDuration(p.videos[k].duration)) {
        p.videos[k].duration = AQ.util.normDuration(clock(sec));
        touched = true;
      }
    });
    persistWatch([id]);
    if (touched) persist();
    if (opts && opts.notify) emit();
  }
  /**
   * @param {string} id Video id.
   * @returns {boolean} True when the video is finished.
   */
  function isWatched(id) {
    return !!(watch[id] && watch[id].done);
  }

  // Adds up the watch progress of a list of videos (each video id counted once).
  // Short names: w = watched seconds, t = total seconds, n = number of unique videos.
  // The percentage is time-based; it never shows 100% unless really finished, and never 0% once something was watched.
  function sumVideos(videos) {
    var seen = {},
      w = 0,
      t = 0,
      done = 0,
      n = 0,
      unknown = 0;
    videos.forEach(function (v) {
      if (seen[v.id]) return;
      seen[v.id] = 1;
      n++;
      var i = watchInfo(v.id, AQ.util.parseDuration(v.duration));
      if (i.done) done++;
      if (i.dur > 0) {
        t += i.dur;
        w += i.watched;
      } else unknown++;
    });
    var pct;
    if (t > 0) {
      pct = Math.round((100 * w) / t);
      if (pct >= 100 && w < t) pct = 99;
      if (pct < 1 && w > 0) pct = 1;
    } else pct = n ? Math.round((100 * done) / n) : 0; // no known durations at all: fall back to counting videos
    return { done: done, total: n, pct: pct, watchedSec: w, totalSec: t, unknown: unknown, timed: t > 0 };
  }
  /**
   * Time-based progress of a playlist.
   * @param {object} p A playlist.
   * @returns {{done: number, total: number, pct: number, watchedSec: number, totalSec: number, unknown: number,
   *            timed: boolean}} `done`/`total` count videos; `timed` is false when no duration is known (pct then counts videos).
   */
  function progress(p) {
    return sumVideos(p.videos);
  }
  /**
   * Progress across all playlists (each unique video counted once).
   * @returns {object} Same shape as progress().
   */
  function overall() {
    var all = [];
    playlists.forEach(function (p) {
      p.videos.forEach(function (v) {
        all.push(v);
      });
    });
    return sumVideos(all);
  }
  /**
   * Human text for a progress object: "14 of 36 min" or "1 hr 2 min of 4 hr 30 min".
   * @param {object} pr A result of progress() or overall().
   * @returns {string} "" when no duration is known.
   */
  function progressTime(pr) {
    var h = AQ.util.humanDuration;
    if (!pr.totalSec) return "";
    var wTxt = pr.watchedSec < 30 ? "0 min" : h(pr.watchedSec);
    if (pr.totalSec < 3600 && pr.watchedSec < 3600) return wTxt.replace(/ min$/, "") + " of " + h(pr.totalSec);
    return wTxt + " of " + h(pr.totalSec) + (pr.unknown ? "+" : "");
  }

  // ===== 6. smart arrange results and re-reading =====
  /**
   * Keep (or clear) the Smart arrange result of a playlist with the playlist itself.
   * Saved silently: the Smart arrange panel repaints itself.
   * @param {string} pid Playlist id.
   * @param {object|null} smart { order, groups, result, provider, model, usage, sig, createdAt } or null.
   * @returns {boolean} False when the playlist is unknown.
   */
  function setSmart(pid, smart) {
    var p = get(pid);
    if (!p) return false;
    if (smart && typeof smart === "object") p.smart = JSON.parse(JSON.stringify(smart));
    else delete p.smart;
    persist();
    return true;
  }
  /**
   * Read IndexedDB again and re-render (after "Import my data" wrote new records).
   * @returns {Promise<void>}
   */
  function reload() {
    return Promise.all([AQ.db.getAll("playlists"), AQ.db.getAll("progress")]).then(function (rs) {
      playlists = fromRecords(rs[0]);
      watch = watchFromRecords(rs[1]);
      emit();
    });
  }

  load();

  AQ.store = {
    setSmart: setSmart,
    reload: reload,
    LIMITS: LIMITS,
    all: all,
    get: get,
    nameTaken: nameTaken,
    indexOfVideo: indexOfVideo,
    create: create,
    createWithVideos: createWithVideos,
    update: update,
    remove: remove,
    addVideo: addVideo,
    removeVideo: removeVideo,
    updateVideo: updateVideo,
    moveVideo: moveVideo,
    isWatched: isWatched,
    progress: progress,
    overall: overall,
    progressTime: progressTime,
    watchInfo: watchInfo,
    watchLabel: watchLabel,
    watchSave: watchSave,
    learnDuration: learnDuration,
    knownDuration: knownDuration,
    clock: clock,
    /** Tell every subscriber to re-render (after silent watchSave() calls). */
    notify: function () {
      emit();
    },
    subscribe: subscribe,
    /** @returns {boolean} False while the browser database cannot be written (changes then live only in memory). */
    storageOk: function () {
      return storageOk;
    },
    /** @returns {boolean} True when the last failed write failed because the browser's storage is full. */
    storageFull: function () {
      return !storageOk && quotaFull;
    }
  };
})();
