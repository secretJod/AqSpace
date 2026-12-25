/* =====================================================================================================
   drive-sync.js - keep this account's data in the user's own Google Drive (AQ.driveSync)

   What this file does:
     Playlists, watch progress, notes (a reference when the shared cache holds them), sticky notes, goals,
     task settings and, only when the user opts in, AI keys are kept in one file, aqspace-sync.json.gz, in the hidden
     app-data folder of the user's Google Drive. Opening AQspace on another device, or after clearing the
     browser, brings everything back. The AQspace server never stores this data and never sees the token.

     When it syncs:
       start-up        a new device with no data shows "Restoring your data" and restores everything
                       before the dashboard is drawn (boot.js waits for beforeApp())
       local changes   20 s after the last change, and at once when the tab is hidden
       tab shown       pulls changes made on other devices (at most once a minute)
       "Sync now"      in Settings
       offline         waits for the browser's "online" event and tries again

     One sync = read the Drive file, merge it with IndexedDB record by record (core/sync-merge.js), write
     the records that changed into IndexedDB, and upload the merged file when it differs from Drive's.
     Before uploading, the file's Drive version is checked again; if another device wrote in between, the
     sync starts over (read, merge, upload), up to MAX_TRIES times.

   Consent:
     Asked once: on a new device on the restore card, on a device that already has data in a dialog.
     "Not now" keeps everything local; Settings has the switch to turn sync on later and to disconnect.
     Google only hands out a token from a popup opened by a click, so after a reload the first click or
     key press anywhere reconnects silently (the user agreed before) and sync resumes.

   State (IndexedDB settings row "driveSync", never synced):
     { enabled: true|false|null, asked, includeKeys, stripKeys, fileId, version, lastSyncedAt,
       known: {store: [keys]}, tombstones: [...], stamps: {setting: {hash, updatedAt}} }
     `known` holds the keys seen at the last check, so a key that disappears becomes a tombstone.

   How it fits:
     Loaded by index.html after db.js, gzip.js, sync-merge.js and drive-client.js. boot.js calls
     beforeApp() before the app scripts load and start() after them. features/settings/sync-section.js
     draws the Settings section from status() and subscribe(). notes-jobs.js fills reference notes from
     the shared cache when they are opened.

   Start reading at:
     `beforeApp()`, then `sync()`.
   ===================================================================================================== */
window.AQ = window.AQ || {};
(function () {
  "use strict";

  var FILE_NAME = "aqspace-sync.json.gz";
  var STATE_NAME = "driveSync";
  var SYNCED_SETTINGS = ["taskProviders"]; // other settings rows are this browser's own bookkeeping
  var DEBOUNCE_MS = 20000;
  var DELETION_CHECK_MS = 1000;
  var PULL_EVERY_MS = 60000;
  var RETRY_MS = 30000;
  var MAX_TRIES = 3;
  var ID_RE = /^[A-Za-z0-9_-]{11}$/;
  var HASH_RE = /^[a-f0-9]{64}$/;
  var DATA_STORES = ["playlists", "progress", "notes", "aiKeys", "settings"];
  /* Synced records that live in localStorage, read and written through their own modules. */
  var LOCAL_STORES = ["sticky", "goals"];

  var M = null; // AQ.syncMerge, read lazily so the file order in index.html stays simple
  var account = null; // the AQspace user id
  var email = "";
  var clientId = "";
  var state = null;
  var phase = "off"; // off | idle | syncing | paused | offline | error
  var message = "";
  var running = null; // the promise of the sync in progress
  var again = false; // a change arrived while syncing: sync once more afterwards
  var dirty = true; // true at start-up: changes from before a reload may not have reached Drive
  var selfWrites = 0; // writes made by this file, so its own change events are ignored
  var localWrites = 0; // the same for sticky notes and goals, which are written synchronously
  var timer = null;
  var deletionTimer = null;
  var retryTimer = null;
  var listeners = [];
  var started = false;

  // ===== 1. state =====
  function blankState() {
    return {
      enabled: null,
      asked: false,
      includeKeys: false,
      stripKeys: false,
      fileId: null,
      version: null,
      lastSyncedAt: null,
      known: null,
      tombstones: [],
      stamps: {}
    };
  }
  function loadState() {
    return AQ.db.setting(STATE_NAME).then(
      function (v) {
        state = Object.assign(blankState(), v && typeof v === "object" ? v : {});
        return state;
      },
      function () {
        state = blankState();
        return state;
      }
    );
  }
  function own(promise) {
    selfWrites++;
    return promise.finally(function () {
      selfWrites--;
    });
  }
  function saveState() {
    return own(AQ.db.setSetting(STATE_NAME, state)).catch(function () {
      /* a full disk: the state is rebuilt on the next sync */
    });
  }

  function setPhase(p, msg) {
    phase = p;
    message = msg || "";
    listeners.slice().forEach(function (fn) {
      try {
        fn(status());
      } catch {
        /* a bad listener must not stop the others */
      }
    });
  }

  /**
   * What Settings shows.
   * @returns {{available: boolean, enabled: boolean, phase: string, message: string, lastSyncedAt: (number|null),
   *   includeKeys: boolean}} phase: off | idle | syncing | paused (needs a click to reconnect) | offline | error.
   */
  function status() {
    return {
      available: available(),
      enabled: !!(state && state.enabled),
      phase: phase,
      message: message,
      lastSyncedAt: state ? state.lastSyncedAt : null,
      includeKeys: !!(state && state.includeKeys)
    };
  }
  /**
   * Listen for status changes.
   * @param {function(object): void} fn Called with status().
   * @returns {function(): void} Stops listening.
   */
  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  /** @returns {boolean} True when sync can work here: a Google account, a client id, IndexedDB and gzip. */
  function available() {
    return !!(account && clientId && AQ.db.available() && AQ.gzip.supported() && typeof fetch === "function");
  }

  // ===== 2. reading this browser's data =====
  function settingsList() {
    return Promise.all(
      SYNCED_SETTINGS.map(function (name) {
        return AQ.db.setting(name);
      })
    ).then(function (values) {
      var now = Date.now();
      var out = [];
      SYNCED_SETTINGS.forEach(function (name, i) {
        if (values[i] === undefined) return;
        var hash = M.stable(values[i]);
        var st = state.stamps[name];
        if (!st || st.hash !== hash) st = state.stamps[name] = { hash: hash, updatedAt: now };
        out.push({ name: name, value: values[i], updatedAt: st.updatedAt });
      });
      return out;
    });
  }
  /* The module behind a localStorage store (AQ.sticky, AQ.goals), or null when it is not loaded. */
  function localModule(store) {
    var mod = AQ[store];
    return mod && typeof mod.syncRecords === "function" ? mod : null;
  }
  function localRecords(store) {
    var mod = localModule(store);
    return mod ? mod.syncRecords() : [];
  }
  function syncedStores() {
    return state.includeKeys ? ["playlists", "progress", "notes", "aiKeys"] : ["playlists", "progress", "notes"];
  }
  function currentKeys() {
    var stores = syncedStores();
    return Promise.all(
      stores.map(function (s) {
        return AQ.db.keys(s);
      })
    ).then(function (lists) {
      var out = {};
      stores.forEach(function (s, i) {
        out[s] = lists[i].map(function (k) {
          return M.syncKey(s, k);
        });
      });
      // A module that is not loaded yet (the restore before the app starts) is left out, so its
      // records are not mistaken for deletions.
      LOCAL_STORES.forEach(function (s) {
        if (!localModule(s)) return;
        out[s] = localRecords(s).map(function (r) {
          return r.id;
        });
      });
      return out;
    });
  }
  /* Keys that disappeared since the last check become tombstones dated now. */
  function noteDeletions() {
    return currentKeys().then(function (now) {
      var gone = state.known ? M.deletions(state.known, now, Date.now()) : [];
      if (gone.length) {
        state.tombstones = state.tombstones.concat(gone);
        dirty = true;
      }
      state.known = now;
    });
  }
  function localDoc() {
    var stores = syncedStores();
    return Promise.all(
      stores
        .map(function (s) {
          return AQ.db.getAll(s);
        })
        .concat([settingsList()])
    ).then(function (rs) {
      var data = { settings: rs[stores.length] };
      stores.forEach(function (s, i) {
        data[s] = rs[i];
      });
      LOCAL_STORES.forEach(function (s) {
        data[s] = localRecords(s);
      });
      return M.buildDoc(data, state.tombstones, { account: account, now: Date.now() });
    });
  }

  // ===== 3. writing merged records into this browser =====
  /* Records from Drive are checked like an imported file before they are written. */
  function clean(store, rec) {
    var N = AQ.migration.normalize;
    if (store === "playlists") return N.playlist(rec, "");
    if (store === "progress") return N.progress(rec.videoId, rec);
    if (store === "aiKeys") return N.aiKey(rec);
    if (store === "settings") {
      if (rec.name !== "taskProviders") return null;
      return { name: rec.name, value: N.taskProviders(rec.value) };
    }
    if (store === "notes") {
      if (rec.notes) return N.note(rec);
      if (!ID_RE.test(String(rec.videoId || "")) || !HASH_RE.test(String(rec.cacheKey || ""))) return null;
      return {
        videoId: rec.videoId,
        language: N.language(rec.language),
        cacheKey: rec.cacheKey,
        formatVersion: rec.formatVersion != null ? String(rec.formatVersion).slice(0, 10) : null,
        title: typeof rec.title === "string" ? rec.title.slice(0, 200) : "",
        notes: null,
        origin: "cache",
        savedAt: M.toMs(rec.savedAt) || Date.now()
      };
    }
    return null;
  }
  function applyLocal(result) {
    var data = {};
    var changed = [];
    LOCAL_STORES.forEach(function (store) {
      var mod = localModule(store);
      if (!mod || (!result.put[store] && !result.del[store])) return;
      localWrites++;
      try {
        mod.applySync(result.put[store] || [], result.del[store] || []);
      } finally {
        localWrites--;
      }
    });
    Object.keys(result.put).forEach(function (store) {
      if (LOCAL_STORES.indexOf(store) >= 0) return;
      data[store] = result.put[store]
        .map(function (r) {
          return clean(store, r);
        })
        .filter(Boolean);
      if (data[store].length) changed.push(store);
    });
    var dels = Object.keys(result.del)
      .filter(function (store) {
        return LOCAL_STORES.indexOf(store) < 0;
      })
      .map(function (store) {
        changed.push(store);
        return own(AQ.db.del(store, result.del[store], true));
      });
    return own(AQ.db.writeAll(data))
      .then(function () {
        return Promise.all(dels);
      })
      .then(function () {
        var uniq = changed.filter(function (s, i) {
          return changed.indexOf(s) === i;
        });
        if (uniq.length) AQ.db.announce(uniq);
      });
  }

  // ===== 4. one sync =====
  function remoteFile() {
    var byName = function () {
      return AQ.driveClient.find(FILE_NAME);
    };
    if (!state.fileId) return byName();
    return AQ.driveClient.meta(state.fileId).catch(function (err) {
      if (err && err.code === "http" && err.status === 404) return byName(); // the user removed it
      throw err;
    });
  }
  function keyMode() {
    if (state.includeKeys) return "sync";
    return state.stripKeys ? "strip" : "keep";
  }

  function attempt(tries) {
    var file = null;
    var result = null;
    return noteDeletions()
      .then(remoteFile)
      .then(function (f) {
        file = f;
        if (file && state.version === file.version && !dirty) return "unchanged";
        return Promise.all([localDoc(), file ? AQ.driveClient.download(file.id) : null]);
      })
      .then(function (pair) {
        if (pair === "unchanged") return null;
        var remote = pair[1];
        if (remote && M.isDoc(remote) && String(remote.account) !== String(account))
          throw Object.assign(new Error("The Drive copy belongs to another AQspace account."), { code: "account" });
        result = M.merge(pair[0], remote, { now: Date.now(), keys: keyMode() });
        return applyLocal(result).then(function () {
          if (!result.remoteChanged) return file;
          var check = file ? AQ.driveClient.meta(file.id) : Promise.resolve(null);
          return check.then(function (fresh) {
            if (file && fresh && fresh.version !== file.version) return "conflict";
            return AQ.driveClient.upload(file ? file.id : null, FILE_NAME, result.doc);
          });
        });
      })
      .then(function (after) {
        if (after === "conflict") {
          if (tries <= 1) throw Object.assign(new Error("Google Drive kept changing; try again."), { code: "busy" });
          return attempt(tries - 1);
        }
        if (after) {
          state.fileId = after.id;
          state.version = after.version;
        }
        if (result) {
          if (result.remoteChanged) state.stripKeys = false;
          state.tombstones = [];
          Object.keys(result.doc.settings).forEach(function (name) {
            var s = result.doc.settings[name];
            state.stamps[name] = { hash: M.stable(s.value), updatedAt: s.updatedAt };
          });
        }
        return currentKeys().then(function (keys) {
          state.known = keys;
          state.lastSyncedAt = Date.now();
          dirty = false;
          return saveState();
        });
      });
  }

  function describe(err) {
    var code = err && err.code;
    if (code === "auth") return ["paused", "Reconnect to Google Drive to keep syncing."];
    if (code === "offline")
      return ["offline", "Offline. Your changes are kept here and sync when you are back online."];
    if (code === "account") return ["error", err.message];
    if (code === "busy") return ["error", err.message];
    return ["error", "Sync failed. AQspace will try again."];
  }

  /**
   * Sync now: pull, merge into IndexedDB, push when needed. Safe to call any time; calls while a sync runs
   * are folded into one more round afterwards.
   * @returns {Promise<void>} Never rejects; the outcome is in status().
   */
  function sync() {
    if (!state || !state.enabled || !available()) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    if (!AQ.driveClient.hasToken()) {
      setPhase("paused", "Reconnect to Google Drive to keep syncing.");
      return Promise.resolve();
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setPhase("offline", "Offline. Your changes are kept here and sync when you are back online.");
      return Promise.resolve();
    }
    clearTimeout(timer);
    clearTimeout(retryTimer);
    setPhase("syncing", "Syncing…");
    running = attempt(MAX_TRIES)
      .then(
        function () {
          setPhase("idle", "");
        },
        function (err) {
          // Keep the real cause visible to whoever is debugging; the status line only shows a summary.
          if (window.console) console.warn("Drive sync failed:", err && err.status ? err.status : "", err);
          var d = describe(err);
          setPhase(d[0], d[1]);
          if (d[0] === "error") retryTimer = setTimeout(sync, RETRY_MS);
          return saveState();
        }
      )
      .then(function () {
        running = null;
        if (again) {
          again = false;
          return sync();
        }
      });
    return running;
  }

  // ===== 5. turning sync on and off =====
  /**
   * Turn sync on. Call it from a click handler: it opens Google's popup straight away.
   * @returns {Promise<boolean>} True when connected and the first sync ran.
   */
  function enable() {
    if (!available() || !AQ.driveClient.ready()) return Promise.resolve(false);
    var asked = AQ.driveClient.requestToken(false);
    return asked.then(
      function () {
        state.enabled = true;
        state.asked = true;
        return saveState()
          .then(sync)
          .then(function () {
            return true;
          });
      },
      function () {
        state.asked = true;
        if (state.enabled !== true) state.enabled = false;
        setPhase(state.enabled ? "paused" : "off", "Google Drive access was not granted.");
        return saveState().then(function () {
          return false;
        });
      }
    );
  }
  /**
   * Stop syncing and revoke AQspace's access to the Drive folder. The file stays in the user's Drive, so
   * turning sync on again later picks it up.
   * @returns {Promise<void>}
   */
  function disconnect() {
    clearTimeout(timer);
    clearTimeout(retryTimer);
    state.enabled = false;
    state.asked = true;
    return AQ.driveClient
      .revoke()
      .then(saveState)
      .then(function () {
        setPhase("off", "");
      });
  }
  /**
   * Choose whether AI keys are synced too. Turning it off removes them from Drive on the next sync.
   * @param {boolean} on
   * @returns {Promise<void>}
   */
  function setIncludeKeys(on) {
    state.includeKeys = !!on;
    state.stripKeys = !on;
    state.known = null; // the set of synced stores changed: start the deletion check afresh
    dirty = true;
    return saveState().then(sync);
  }

  // ===== 6. scheduling =====
  function schedule() {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(sync, DEBOUNCE_MS);
  }
  function onDbChange(stores, fromOtherTab) {
    if (fromOtherTab || selfWrites > 0 || !state || !state.enabled) return;
    var relevant = stores.some(function (s) {
      return DATA_STORES.indexOf(s) >= 0;
    });
    if (!relevant) return;
    changedHere();
  }
  /* A sticky note or goal changed in this tab (not by a sync). */
  function onLocalChange() {
    if (localWrites > 0 || !state || !state.enabled) return;
    changedHere();
  }
  function changedHere() {
    clearTimeout(deletionTimer);
    deletionTimer = setTimeout(function () {
      noteDeletions().then(saveState, function () {});
    }, DELETION_CHECK_MS);
    schedule();
  }
  /* After a reload the token is gone. The first click or key press asks Google again without a prompt. */
  function reconnectOnGesture() {
    var handler = function () {
      document.removeEventListener("pointerdown", handler, true);
      document.removeEventListener("keydown", handler, true);
      if (!state.enabled || AQ.driveClient.hasToken() || !AQ.driveClient.ready()) return;
      AQ.driveClient.requestToken(false).then(sync, function () {
        setPhase("paused", "Reconnect to Google Drive to keep syncing.");
      });
    };
    document.addEventListener("pointerdown", handler, true);
    document.addEventListener("keydown", handler, true);
  }
  /**
   * Reconnect from a click (Settings "Reconnect"), then sync.
   * @returns {Promise<void>}
   */
  function reconnect() {
    if (!AQ.driveClient.ready()) return Promise.resolve();
    return AQ.driveClient.requestToken(false).then(sync, function () {
      setPhase("paused", "Google Drive access was not granted.");
    });
  }

  // ===== 7. the restore card (new device) =====
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(label, cls) {
    var b = el("button", cls, label);
    b.type = "button";
    return b;
  }
  function isEmpty() {
    return Promise.all([AQ.db.keys("playlists"), AQ.db.keys("progress"), AQ.db.keys("notes")]).then(
      function (rs) {
        return !rs[0].length && !rs[1].length && !rs[2].length;
      },
      function () {
        return false;
      }
    );
  }
  function restoreCard() {
    return new Promise(function (resolve) {
      var screen = el("div", "authscreen");
      screen.dataset.kind = "restore";
      var card = el("section", "authcard");
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-labelledby", "restore-title");
      card.setAttribute("aria-describedby", "restore-desc");
      var brand = el("div", "authcard__brand");
      var mark = el("span", "logo__mark", "AQ");
      mark.setAttribute("aria-hidden", "true");
      brand.appendChild(mark);
      brand.appendChild(el("span", "authcard__name", "AQspace"));
      var title = el("h1", "authcard__title", "Bring your data to this device");
      title.id = "restore-title";
      var desc = el(
        "p",
        "authcard__desc",
        "Keep your AQspace data in your Google Drive so it follows you to any device. It goes in a hidden " +
          "folder only AQspace can open; our server never keeps a copy."
      );
      desc.id = "restore-desc";
      desc.setAttribute("aria-live", "polite");
      var row = el("div", "modal__row");
      var go = button("Continue with Google Drive", "btn btn--white");
      var skip = button("Not now", "btn btn--ghost");
      row.appendChild(skip);
      row.appendChild(go);
      [brand, title, desc, row].forEach(function (n) {
        card.appendChild(n);
      });
      screen.appendChild(card);
      document.body.appendChild(screen);
      go.focus();

      function done() {
        screen.remove();
        resolve();
      }
      skip.addEventListener("click", function () {
        state.asked = true;
        if (state.enabled !== true) state.enabled = false;
        saveState().then(done);
      });
      go.addEventListener("click", function () {
        go.disabled = true;
        skip.disabled = true;
        var connecting = enable(); // opens the popup inside this click
        title.textContent = "Restoring your data";
        desc.textContent = "Getting your playlists, progress and notes from Google Drive…";
        connecting.then(function (ok) {
          if (ok && phase === "idle") {
            done();
            return;
          }
          title.textContent = ok ? "Your data could not be restored yet" : "Google Drive was not connected";
          desc.textContent = ok
            ? message + " You can carry on; AQspace keeps trying in the background."
            : "You can carry on with this device only and turn sync on later in Settings.";
          row.textContent = "";
          var cont = button("Continue", "btn btn--white");
          cont.addEventListener("click", done);
          row.appendChild(cont);
          cont.focus();
        });
      });
    });
  }

  /**
   * Start-up step, called by boot.js after the account's database is open and before the app loads.
   * A device with no data and sync not declined shows the restore card and waits for it, so the dashboard
   * is drawn from the restored data.
   * @param {string|null} base Where the API is (unused today; kept for symmetry with migration.run).
   * @param {object|null} st The /auth/status reply.
   * @returns {Promise<void>} Never rejects.
   */
  function beforeApp(base, st) {
    M = AQ.syncMerge;
    var signedIn = st && st.authMode === "google" && st.signedIn && st.user && st.user.id != null;
    account = signedIn ? String(st.user.id) : null;
    email = signedIn && typeof st.user.email === "string" ? st.user.email : "";
    clientId = signedIn && typeof st.googleClientId === "string" ? st.googleClientId : "";
    if (!available()) return Promise.resolve();
    return loadState()
      .then(function () {
        if (state.enabled === false) return;
        return isEmpty().then(function (empty) {
          if (!empty) return;
          return AQ.driveClient.init(clientId, email).then(restoreCard, function () {
            /* Google's script is blocked or offline: start without restoring */
          });
        });
      })
      .catch(function (err) {
        if (window.console) console.error(err);
      });
  }

  /**
   * Called by boot.js once the app scripts are loaded: watch for changes, reconnect, and ask existing users
   * once whether to turn sync on.
   */
  function start() {
    if (started || !available() || !state) return;
    started = true;
    AQ.db.onChange(onDbChange);
    LOCAL_STORES.forEach(function (store) {
      var mod = localModule(store);
      if (mod) mod.subscribe(onLocalChange);
    });
    document.addEventListener("visibilitychange", function () {
      if (!state.enabled) return;
      if (document.visibilityState === "hidden") {
        if (dirty) sync();
      } else if (!state.lastSyncedAt || Date.now() - state.lastSyncedAt > PULL_EVERY_MS) sync();
    });
    window.addEventListener("online", function () {
      if (state.enabled) sync();
    });
    AQ.driveClient.init(clientId, email).then(
      function () {
        if (state.enabled) {
          if (AQ.driveClient.hasToken()) setPhase("idle", "");
          else {
            setPhase("paused", "Reconnect to Google Drive to keep syncing.");
            reconnectOnGesture();
          }
        } else {
          setPhase("off", "");
          if (!state.asked) setTimeout(askOnce, 1500);
        }
      },
      function () {
        setPhase(state.enabled ? "error" : "off", "Google sign-in could not be loaded.");
      }
    );
  }
  /* The one-time question for a device that already has data. */
  function askOnce() {
    if (!AQ.dialog || (AQ.dialog.isOpen && AQ.dialog.isOpen())) {
      setTimeout(askOnce, 5000);
      return;
    }
    state.asked = true;
    saveState();
    AQ.dialog.confirm(
      {
        kind: "Sync",
        title: "Keep your data on every device?",
        message:
          "Keep your AQspace data in your Google Drive so it follows you to any device. It goes in a hidden " +
          "folder only AQspace can open; our server never keeps a copy. You can change this in Settings.",
        confirmLabel: "Use Google Drive"
      },
      enable
    );
  }

  AQ.driveSync = {
    FILE_NAME: FILE_NAME,
    beforeApp: beforeApp,
    start: start,
    status: status,
    subscribe: subscribe,
    sync: sync,
    enable: enable,
    reconnect: reconnect,
    disconnect: disconnect,
    setIncludeKeys: setIncludeKeys
  };
})();
