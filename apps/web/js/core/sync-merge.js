/* =====================================================================================================
   sync-merge.js - merge this browser's data with the copy in the user's Google Drive (AQ.syncMerge)

   What this file does:
     Pure functions, no I/O. They turn the account's IndexedDB records into the Drive sync document and
     merge two such documents record by record:

       one record, two copies     the newer one wins (playlists/progress/aiKeys: updatedAt, notes: savedAt,
                                  sticky notes and goals: updated, settings: the time this browser
                                  first saw the current value)
       a record and a tombstone   the tombstone wins when it is at least as new as the record, so a record
                                  edited after it was deleted somewhere else comes back
       tombstones                 kept for TOMBSTONE_DAYS, then dropped (a device that has been offline
                                  longer than that may bring a deleted record back, which is the safe side)

     Notes that are in the shared notes cache (they have a cacheKey) travel as a small reference only; the
     body is fetched again from the server when the notes are opened. Notes that exist only in this browser
     travel in full.

   How it fits:
     Loaded by index.html before drive-sync.js, which is its only caller. It also runs under Node
     (module.exports), so test/sync-merge.test.js can check it with `npm test`.

   Start reading at:
     `merge()`, then `buildDoc()`.
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var SCHEMA = "aqspace.sync";
  var VERSION = 1;
  var TOMBSTONE_DAYS = 90;
  var DAY_MS = 24 * 60 * 60 * 1000;

  /* How each synced store names and dates its records. Settings are records {name, value, updatedAt}. */
  var SPECS = {
    playlists: { key: field("id"), time: field("updatedAt") },
    progress: { key: field("videoId"), time: field("updatedAt") },
    notes: {
      key: function (r) {
        return r.videoId && r.language ? r.videoId + "|" + r.language : "";
      },
      time: field("savedAt")
    },
    aiKeys: { key: field("provider"), time: field("updatedAt") },
    settings: { key: field("name"), time: field("updatedAt") },
    // The sticky board and goals live in localStorage; drive-sync.js reads and writes them through their
    // own modules. Goals saved before they carried `updated` fall back to their creation time.
    sticky: { key: field("id"), time: field("updated") },
    goals: {
      key: field("id"),
      time: function (r) {
        return r.updated || r.created;
      }
    }
  };
  /* Stores that leave tombstones when a record is deleted (settings are only ever overwritten). */
  var TOMBSTONE_STORES = ["playlists", "progress", "notes", "aiKeys", "sticky", "goals"];
  /* Stores every sync document carries (aiKeys only when the user syncs them). */
  var DOC_STORES = ["playlists", "progress", "notes", "sticky", "goals"];

  function field(name) {
    return function (r) {
      return r[name];
    };
  }

  /**
   * A timestamp in milliseconds from a number or an ISO string.
   * @param {*} v
   * @returns {number} 0 when v is not a usable time.
   */
  function toMs(v) {
    if (typeof v === "number" && isFinite(v) && v > 0) return v;
    var t = typeof v === "string" ? Date.parse(v) : NaN;
    return isNaN(t) ? 0 : t;
  }

  /**
   * JSON with object keys sorted, so two equal values always give the same text.
   * @param {*} v
   * @returns {string}
   */
  function stable(v) {
    if (v === undefined) return "null";
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
    return (
      "{" +
      Object.keys(v)
        .sort()
        .filter(function (k) {
          return v[k] !== undefined;
        })
        .map(function (k) {
          return JSON.stringify(k) + ":" + stable(v[k]);
        })
        .join(",") +
      "}"
    );
  }

  /**
   * The key of a record as IndexedDB knows it (notes use [videoId, language]).
   * @param {string} store
   * @param {string} key The sync key from SPECS.
   * @returns {*}
   */
  function dbKey(store, key) {
    if (store !== "notes") return key;
    var i = key.indexOf("|");
    return [key.slice(0, i), key.slice(i + 1)];
  }

  /**
   * How a notes record travels: a reference when the shared cache holds the body, else the whole record.
   * @param {object} rec A notes record from IndexedDB.
   * @returns {object}
   */
  function noteForDrive(rec) {
    if (!rec.cacheKey) {
      var full = Object.assign({}, rec);
      delete full.title;
      return full;
    }
    var meta = rec.notes && rec.notes.meta;
    return {
      videoId: rec.videoId,
      language: rec.language,
      cacheKey: rec.cacheKey,
      formatVersion: rec.formatVersion == null ? null : rec.formatVersion,
      title: meta && typeof meta.title === "string" ? meta.title.slice(0, 200) : rec.title || "",
      savedAt: rec.savedAt
    };
  }

  /**
   * A notes record from Drive as this browser stores it. A reference becomes a stub without a body
   * (notes: null) that notes-jobs.js fills from the shared cache when the notes are opened.
   * @param {object} rec
   * @returns {object}
   */
  function noteForBrowser(rec) {
    if (!rec.cacheKey || rec.notes) return Object.assign({}, rec);
    return {
      videoId: rec.videoId,
      language: rec.language,
      cacheKey: rec.cacheKey,
      formatVersion: rec.formatVersion == null ? null : rec.formatVersion,
      title: rec.title || "",
      notes: null,
      origin: "cache",
      savedAt: rec.savedAt
    };
  }

  /**
   * The sync document for this browser's data.
   * @param {{playlists: Array, progress: Array, notes: Array, sticky?: Array, goals?: Array, aiKeys?: Array,
   *   settings: Array}} data Records from IndexedDB, plus sticky notes and goals from their modules;
   *   settings are {name, value, updatedAt}. aiKeys only when the user syncs them.
   * @param {Array<{store: string, key: string, deletedAt: number}>} tombstones Deletions not yet expired.
   * @param {{account: string, now: number}} meta
   * @returns {object} {schema, version, account, updatedAt, playlists, progress, notes, sticky, goals,
   *   settings, tombstones,
   *   aiKeys?}
   */
  function buildDoc(data, tombstones, meta) {
    var settings = {};
    (data.settings || []).forEach(function (s) {
      settings[s.name] = { value: s.value, updatedAt: toMs(s.updatedAt) };
    });
    var doc = {
      schema: SCHEMA,
      version: VERSION,
      account: String(meta.account == null ? "" : meta.account),
      updatedAt: new Date(meta.now).toISOString(),
      playlists: (data.playlists || []).slice(),
      progress: (data.progress || []).slice(),
      notes: (data.notes || []).map(noteForDrive),
      sticky: (data.sticky || []).slice(),
      goals: (data.goals || []).slice(),
      settings: settings,
      tombstones: (tombstones || []).slice()
    };
    if (Array.isArray(data.aiKeys)) doc.aiKeys = data.aiKeys.slice();
    return doc;
  }

  /**
   * Is this a sync document we understand? Anything else is treated as "no data in Drive yet".
   * @param {*} doc
   * @returns {boolean}
   */
  function isDoc(doc) {
    return !!doc && typeof doc === "object" && doc.schema === SCHEMA && doc.version === VERSION;
  }

  function recordsOf(doc, store) {
    if (!doc) return [];
    if (store === "settings") {
      var s = doc.settings && typeof doc.settings === "object" ? doc.settings : {};
      return Object.keys(s)
        .filter(function (name) {
          return s[name] && typeof s[name] === "object";
        })
        .map(function (name) {
          return { name: name, value: s[name].value, updatedAt: toMs(s[name].updatedAt) };
        });
    }
    return Array.isArray(doc[store]) ? doc[store] : [];
  }

  function byKey(store, list) {
    var map = new Map();
    list.forEach(function (r) {
      if (!r || typeof r !== "object") return;
      var k = SPECS[store].key(r);
      if (typeof k !== "string" || !k) return;
      var old = map.get(k);
      if (!old || toMs(SPECS[store].time(r)) > toMs(SPECS[store].time(old))) map.set(k, r);
    });
    return map;
  }

  /* store -> Map(key -> deletedAt), the newest deletion of every key over all given lists */
  function tombstoneMap(lists, minTime) {
    var out = {};
    lists.forEach(function (list) {
      (Array.isArray(list) ? list : []).forEach(function (t) {
        if (!t || !SPECS[t.store] || typeof t.key !== "string" || !t.key) return;
        var at = toMs(t.deletedAt);
        if (at < minTime) return;
        var m = out[t.store] || (out[t.store] = new Map());
        if (!m.has(t.key) || m.get(t.key) < at) m.set(t.key, at);
      });
    });
    return out;
  }

  /* One sorted text per document, to tell whether the merge changed what Drive holds. */
  function fingerprint(doc, stores) {
    if (!doc) return "";
    var parts = stores.map(function (store) {
      var list = Array.from(byKey(store, recordsOf(doc, store)).entries()).sort(function (a, b) {
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      });
      return store + ":" + stable(list);
    });
    var tombs = (Array.isArray(doc.tombstones) ? doc.tombstones : [])
      .filter(function (t) {
        return t && stores.indexOf(t.store) >= 0;
      })
      .map(function (t) {
        return t.store + "|" + t.key + "|" + toMs(t.deletedAt);
      })
      .sort();
    return parts.join("\n") + "\ntombstones:" + tombs.join(",");
  }

  /**
   * Merge this browser's document with the one in Drive.
   * @param {object} local The document buildDoc() made from IndexedDB (with this browser's tombstones).
   * @param {object|null} remote The document read from Drive, or null when there is none yet.
   * @param {{now: number, keys: string}} opts keys: "sync" merges aiKeys both ways; "keep" leaves Drive's
   *   aiKeys untouched and does not apply them here; "strip" removes them from Drive.
   * @returns {{doc: object, put: Object<string, Array<object>>, del: Object<string, Array<*>>,
   *   localChanged: boolean, remoteChanged: boolean}} doc is the merged document to upload; put/del are the
   *   writes that bring IndexedDB to the merged state (keys in IndexedDB form); remoteChanged says whether
   *   doc differs from `remote`, so it must be uploaded.
   */
  function merge(local, remote, opts) {
    var now = opts.now;
    var keyMode = opts.keys || "keep";
    if (!isDoc(remote)) remote = null;
    var stores = DOC_STORES.concat(["settings"]);
    if (keyMode === "sync") stores.push("aiKeys");
    var minTime = now - TOMBSTONE_DAYS * DAY_MS;
    var tombs = tombstoneMap([local.tombstones, remote && remote.tombstones], minTime);

    var out = buildDoc({}, [], { account: local.account, now: now });
    out.settings = {};
    var put = {};
    var del = {};

    stores.forEach(function (store) {
      var spec = SPECS[store];
      var L = byKey(store, recordsOf(local, store));
      var R = byKey(store, recordsOf(remote, store));
      var T = (TOMBSTONE_STORES.indexOf(store) >= 0 && tombs[store]) || new Map();
      var keys = new Set([].concat(Array.from(L.keys()), Array.from(R.keys()), Array.from(T.keys())));
      var kept = [];
      keys.forEach(function (k) {
        var l = L.get(k);
        var r = R.get(k);
        var winner = l && r ? (toMs(spec.time(l)) >= toMs(spec.time(r)) ? l : r) : l || r;
        var deletedAt = T.get(k);
        if (deletedAt != null && (!winner || deletedAt >= toMs(spec.time(winner)))) {
          out.tombstones.push({ store: store, key: k, deletedAt: deletedAt });
          if (l) (del[store] || (del[store] = [])).push(dbKey(store, k));
          return;
        }
        if (!winner) return;
        kept.push(store === "notes" ? noteForDrive(winner) : winner);
        if (winner === r && winner !== l)
          (put[store] || (put[store] = [])).push(store === "notes" ? noteForBrowser(winner) : winner);
      });
      if (store === "settings")
        kept.forEach(function (s) {
          out.settings[s.name] = { value: s.value, updatedAt: toMs(s.updatedAt) };
        });
      else out[store] = kept;
    });

    if (keyMode === "keep" && remote) {
      if (Array.isArray(remote.aiKeys)) out.aiKeys = remote.aiKeys.slice();
      var keyTombs = tombstoneMap([remote.tombstones], minTime).aiKeys;
      if (keyTombs)
        keyTombs.forEach(function (at, k) {
          out.tombstones.push({ store: "aiKeys", key: k, deletedAt: at });
        });
    }

    var compareStores = stores.concat(keyMode === "sync" ? [] : ["aiKeys"]);
    var changedRemote = !remote || fingerprint(out, compareStores) !== fingerprint(remote, compareStores);
    var changedLocal = Object.keys(put).length > 0 || Object.keys(del).length > 0;
    return { doc: out, put: put, del: del, localChanged: changedLocal, remoteChanged: changedRemote };
  }

  /**
   * Tombstones for records that were in `before` and are gone from `after`. A store missing from `after`
   * was not read this time, so nothing in it counts as deleted.
   * @param {Object<string, Array<string>>} before store -> sync keys seen last time
   * @param {Object<string, Array<string>>} after store -> sync keys now
   * @param {number} now
   * @returns {Array<{store: string, key: string, deletedAt: number}>}
   */
  function deletions(before, after, now) {
    var out = [];
    Object.keys(before || {}).forEach(function (store) {
      if (TOMBSTONE_STORES.indexOf(store) < 0 || !after || !Array.isArray(after[store])) return;
      var still = new Set((after && after[store]) || []);
      (before[store] || []).forEach(function (k) {
        if (!still.has(k)) out.push({ store: store, key: k, deletedAt: now });
      });
    });
    return out;
  }

  /**
   * The sync key of a record (as used in tombstones).
   * @param {string} store
   * @param {object|Array} recOrDbKey A record, or an IndexedDB key (notes: [videoId, language]).
   * @returns {string}
   */
  function syncKey(store, recOrDbKey) {
    if (store === "notes" && Array.isArray(recOrDbKey)) return recOrDbKey[0] + "|" + recOrDbKey[1];
    if (recOrDbKey && typeof recOrDbKey === "object") return SPECS[store].key(recOrDbKey) || "";
    return String(recOrDbKey);
  }

  var api = {
    SCHEMA: SCHEMA,
    VERSION: VERSION,
    TOMBSTONE_DAYS: TOMBSTONE_DAYS,
    DOC_STORES: DOC_STORES,
    toMs: toMs,
    stable: stable,
    buildDoc: buildDoc,
    isDoc: isDoc,
    merge: merge,
    deletions: deletions,
    syncKey: syncKey,
    dbKey: dbKey,
    noteForDrive: noteForDrive,
    noteForBrowser: noteForBrowser
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.syncMerge = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
