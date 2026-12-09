/* =====================================================================================================
   db.js - this account's data in the browser: one IndexedDB database per account (AQ.db)

   What this file does:
     Opens the account's IndexedDB database and offers small promise helpers to read and write it.
     Playlists, watch progress, notes, AI keys and task settings live here; the server keeps only the
     Google account and the session. Small preferences (goals, streak, sticky notes) stay in localStorage
     through AQ.storage.

       local mode (sign-in off)       database "aq.local"
       Google mode, signed in         database "aq.u<safeId(userId)>"   (same escaping as storage.js)
       signed out / unknown account   no database: an in-memory copy that is gone with the page

   Stores (version 1):
     playlists  keyPath "id"                    indexes: updatedAt, videoIds (multiEntry)
     progress   keyPath "videoId"               index:   updatedAt
     notes      keyPath ["videoId","language"]  indexes: cacheKey, savedAt
     aiKeys     keyPath "provider"
     settings   keyPath "name"                  { name, value }: taskProviders, migration, schema, ...

   How it fits:
     Loaded by index.html right after storage.js. boot.js calls AQ.db.open(AQ.storage.dbName()) once the
     account is known and before any feature runs, so every feature can rely on AQ.db being ready.
     store.js keeps playlists and progress, notes-jobs.js the notes, ai-keys.js the keys and task
     providers, migration.js and data-transfer.js write whole snapshots with writeAll().
     Other tabs of the same account are told about writes through a BroadcastChannel (onChange).

   Errors:
     Every helper returns a promise that rejects with the IndexedDB error. isQuotaError(err) tells a full
     disk apart, so callers can show a clear message instead of a generic one.

   Start reading at:
     `open()`, then `writeAll()`. Next file: core/migration.js.
   ===================================================================================================== */
window.AQ = window.AQ || {};
(function () {
  "use strict";

  var VERSION = 1;
  var STORES = {
    playlists: {
      keyPath: "id",
      indexes: [
        ["updatedAt", "updatedAt"],
        ["videoIds", "videoIds", { multiEntry: true }]
      ]
    },
    progress: { keyPath: "videoId", indexes: [["updatedAt", "updatedAt"]] },
    notes: {
      keyPath: ["videoId", "language"],
      indexes: [
        ["cacheKey", "cacheKey"],
        ["savedAt", "savedAt"]
      ]
    },
    aiKeys: { keyPath: "provider", indexes: [] },
    settings: { keyPath: "name", indexes: [] }
  };
  var STORE_NAMES = Object.keys(STORES);

  var idb = null; // the open IDBDatabase, or null when running from memory
  var dbName = null;
  var memory = null; // { store: Map(keyString -> record) } when there is no database
  var channel = null;
  var listeners = [];
  var persistAsked = false;

  // ===== 1. memory fallback (signed out, private mode, IndexedDB blocked) =====
  function memKey(store, keyOrRec, isRecord) {
    var kp = STORES[store].keyPath;
    var key = keyOrRec;
    if (isRecord)
      key = Array.isArray(kp)
        ? kp.map(function (k) {
            return keyOrRec[k];
          })
        : keyOrRec[kp];
    return JSON.stringify(key);
  }
  function freshMemory() {
    var m = {};
    STORE_NAMES.forEach(function (s) {
      m[s] = new Map();
    });
    return m;
  }
  function copy(x) {
    return x == null ? x : JSON.parse(JSON.stringify(x));
  }

  // ===== 2. opening =====
  function upgrade(db) {
    STORE_NAMES.forEach(function (name) {
      if (db.objectStoreNames.contains(name)) return;
      var def = STORES[name];
      var os = db.createObjectStore(name, { keyPath: def.keyPath });
      def.indexes.forEach(function (ix) {
        os.createIndex(ix[0], ix[1], ix[2] || {});
      });
    });
  }

  /**
   * Open the account's database. Called once by boot.js before any feature loads.
   * @param {string|null} name The database name from AQ.storage.dbName(); null keeps the data in memory.
   * @returns {Promise<boolean>} True when a real database is open; false when the data lives in memory
   *   (no account, or IndexedDB is unavailable). Never rejects.
   */
  function open(name) {
    dbName = name || null;
    memory = freshMemory();
    if (!name || typeof indexedDB === "undefined") return Promise.resolve(false);
    return new Promise(function (resolve) {
      var req;
      try {
        req = indexedDB.open(name, VERSION);
      } catch {
        resolve(false);
        return;
      }
      req.onupgradeneeded = function () {
        upgrade(req.result);
      };
      req.onsuccess = function () {
        idb = req.result;
        memory = null;
        // another tab deleted or upgraded this database: let go so it is not blocked
        idb.onversionchange = function () {
          idb.close();
          idb = null;
        };
        if (typeof BroadcastChannel === "function") {
          channel = new BroadcastChannel("aq-db:" + name);
          channel.onmessage = function (e) {
            notify(e.data && e.data.stores, true);
          };
        }
        resolve(true);
      };
      req.onerror = function () {
        resolve(false);
      };
      req.onblocked = function () {
        resolve(false);
      };
    });
  }

  // ===== 3. requests and transactions =====
  function asPromise(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error);
      };
    });
  }
  /* Runs fn(tx) in one transaction over `stores`; resolves fn's result once the transaction committed. */
  function tx(stores, mode, fn) {
    if (!idb) return Promise.reject(new Error("no database"));
    return new Promise(function (resolve, reject) {
      var t, out;
      try {
        t = idb.transaction(stores, mode);
        out = fn(t);
      } catch (e) {
        reject(e);
        return;
      }
      t.oncomplete = function () {
        Promise.resolve(out).then(resolve, reject);
      };
      t.onerror = function () {
        reject(t.error);
      };
      t.onabort = function () {
        reject(t.error || new Error("transaction aborted"));
      };
    });
  }

  function notify(stores, fromOtherTab) {
    if (!fromOtherTab && channel) {
      try {
        channel.postMessage({ stores: stores });
      } catch {
        /* channel closed */
      }
    }
    listeners.slice().forEach(function (fn) {
      try {
        fn(stores || [], !!fromOtherTab);
      } catch {
        /* a bad listener must not stop the others */
      }
    });
  }

  /**
   * One record by key.
   * @param {string} store Store name.
   * @param {*} key The key (an array for notes: [videoId, language]).
   * @returns {Promise<object|undefined>}
   */
  function get(store, key) {
    if (!idb) return Promise.resolve(copy(memory[store].get(JSON.stringify(key))));
    return tx([store], "readonly", function (t) {
      return asPromise(t.objectStore(store).get(key));
    });
  }
  /**
   * Every record of a store.
   * @param {string} store
   * @returns {Promise<Array<object>>}
   */
  function getAll(store) {
    if (!idb) return Promise.resolve(Array.from(memory[store].values()).map(copy));
    return tx([store], "readonly", function (t) {
      return asPromise(t.objectStore(store).getAll());
    });
  }
  /**
   * Every key of a store (cheap: notes bodies are not read).
   * @param {string} store
   * @returns {Promise<Array<*>>}
   */
  function keys(store) {
    if (!idb)
      return Promise.resolve(
        Array.from(memory[store].keys()).map(function (k) {
          return JSON.parse(k);
        })
      );
    return tx([store], "readonly", function (t) {
      return asPromise(t.objectStore(store).getAllKeys());
    });
  }
  /**
   * Records of an index value (for example notes by cacheKey).
   * @param {string} store
   * @param {string} index
   * @param {*} value
   * @returns {Promise<Array<object>>}
   */
  function byIndex(store, index, value) {
    if (!idb) {
      var field = index; // every index is named after the field it covers
      return getAll(store).then(function (all) {
        return all.filter(function (r) {
          var v = r[field];
          return Array.isArray(v) ? v.indexOf(value) >= 0 : v === value;
        });
      });
    }
    return tx([store], "readonly", function (t) {
      return asPromise(t.objectStore(store).index(index).getAll(value));
    });
  }
  /**
   * The index keys of a store with their primary keys, without reading the records (records whose
   * indexed field is null or missing are not in the index).
   * @param {string} store
   * @param {string} index
   * @returns {Promise<Array<{key: *, primaryKey: *}>>}
   */
  function indexKeys(store, index) {
    if (!idb) {
      var kp = STORES[store].keyPath;
      return getAll(store).then(function (all) {
        return all
          .filter(function (r) {
            return r[index] != null;
          })
          .map(function (r) {
            return {
              key: r[index],
              primaryKey: Array.isArray(kp)
                ? kp.map(function (k) {
                    return r[k];
                  })
                : r[kp]
            };
          });
      });
    }
    return tx([store], "readonly", function (t) {
      return new Promise(function (resolve, reject) {
        var out = [];
        var req = t.objectStore(store).index(index).openKeyCursor();
        req.onsuccess = function () {
          var c = req.result;
          if (!c) {
            resolve(out);
            return;
          }
          out.push({ key: c.key, primaryKey: c.primaryKey });
          c.continue();
        };
        req.onerror = function () {
          reject(req.error);
        };
      });
    });
  }
  /**
   * Insert or replace records in one transaction.
   * @param {string} store
   * @param {object|Array<object>} records
   * @returns {Promise<void>} Rejects with the IndexedDB error (see isQuotaError).
   */
  function put(store, records) {
    var list = Array.isArray(records) ? records : [records];
    if (!idb) {
      list.forEach(function (r) {
        memory[store].set(memKey(store, r, true), copy(r));
      });
      notify([store]);
      return Promise.resolve();
    }
    return tx([store], "readwrite", function (t) {
      var os = t.objectStore(store);
      list.forEach(function (r) {
        os.put(r);
      });
    }).then(function () {
      notify([store]);
    });
  }
  /**
   * Delete records by key.
   * @param {string} store
   * @param {*|Array<*>} keyOrKeys One key, or (with `many`) an array of keys.
   * @param {boolean} [many] True when keyOrKeys is a list of keys.
   * @returns {Promise<void>}
   */
  function del(store, keyOrKeys, many) {
    var list = many ? keyOrKeys : [keyOrKeys];
    if (!idb) {
      list.forEach(function (k) {
        memory[store].delete(JSON.stringify(k));
      });
      notify([store]);
      return Promise.resolve();
    }
    return tx([store], "readwrite", function (t) {
      var os = t.objectStore(store);
      list.forEach(function (k) {
        os.delete(k);
      });
    }).then(function () {
      notify([store]);
    });
  }

  /**
   * Make a store hold exactly `records` (one transaction: records not listed are deleted).
   * @param {string} store
   * @param {Array<object>} records
   * @returns {Promise<void>}
   */
  function replace(store, records) {
    if (!idb) {
      memory[store] = new Map();
      return put(store, records);
    }
    return tx([store], "readwrite", function (t) {
      var os = t.objectStore(store);
      os.clear();
      records.forEach(function (r) {
        os.put(r);
      });
    }).then(function () {
      notify([store]);
    });
  }

  /**
   * Write several stores in ONE transaction, so either everything lands or nothing does (migration, import).
   * @param {{playlists?: Array, progress?: Array, notes?: Array, aiKeys?: Array, settings?: Array}} data
   * @returns {Promise<void>}
   */
  function writeAll(data) {
    var stores = STORE_NAMES.filter(function (s) {
      return Array.isArray(data[s]) && data[s].length;
    });
    if (!stores.length) return Promise.resolve();
    if (!idb) {
      stores.forEach(function (s) {
        data[s].forEach(function (r) {
          memory[s].set(memKey(s, r, true), copy(r));
        });
      });
      notify(stores);
      return Promise.resolve();
    }
    return tx(stores, "readwrite", function (t) {
      stores.forEach(function (s) {
        var os = t.objectStore(s);
        data[s].forEach(function (r) {
          os.put(r);
        });
      });
    }).then(function () {
      notify(stores);
    });
  }

  /**
   * Everything in the database, for the "Export my data" file.
   * @returns {Promise<{playlists: Array, progress: Array, notes: Array, aiKeys: Array, settings: Array}>}
   */
  function exportAll() {
    var out = {};
    return STORE_NAMES.reduce(function (p, s) {
      return p.then(function () {
        return getAll(s).then(function (rows) {
          out[s] = rows;
        });
      });
    }, Promise.resolve()).then(function () {
      return out;
    });
  }

  var preloaded = {};
  /**
   * Read whole stores once, so scripts that load next can start synchronously (boot.js calls it).
   * @param {Array<string>} stores Store names.
   * @returns {Promise<void>} Never rejects; a store that cannot be read preloads as [].
   */
  function preload(stores) {
    return Promise.all(
      stores.map(function (s) {
        return getAll(s).then(
          function (rows) {
            preloaded[s] = rows;
          },
          function () {
            preloaded[s] = [];
          }
        );
      })
    ).then(function () {});
  }
  /**
   * The rows preload() read, handed over once (the caller owns them afterwards).
   * @param {string} store
   * @returns {Array<object>} The rows, or [] when the store was not preloaded.
   */
  function initial(store) {
    var rows = preloaded[store] || [];
    delete preloaded[store];
    return rows;
  }

  /**
   * A value from the settings store.
   * @param {string} name
   * @returns {Promise<*>} The value, or undefined.
   */
  function setting(name) {
    return get("settings", name).then(function (r) {
      return r ? r.value : undefined;
    });
  }
  /**
   * @param {string} name
   * @param {*} value Must be structured-cloneable.
   * @returns {Promise<void>}
   */
  function setSetting(name, value) {
    return put("settings", { name: name, value: value });
  }

  /**
   * Ask the browser once not to evict this site's data under storage pressure. Never rejects.
   * @returns {Promise<boolean>} Whether the storage is persistent.
   */
  function persist() {
    if (persistAsked || !idb || !navigator.storage || typeof navigator.storage.persist !== "function")
      return Promise.resolve(false);
    persistAsked = true;
    return navigator.storage.persist().catch(function () {
      return false;
    });
  }

  /**
   * Delete this account's database ("forget this account"). Closes it first.
   * @returns {Promise<void>}
   */
  function forget() {
    if (!dbName) return Promise.resolve();
    if (idb) {
      idb.close();
      idb = null;
    }
    memory = freshMemory();
    return asPromise(indexedDB.deleteDatabase(dbName)).then(function () {
      notify(STORE_NAMES);
    });
  }

  /**
   * @param {*} err An error from a write.
   * @returns {boolean} True when the browser refused the write because the disk or quota is full.
   */
  function isQuotaError(err) {
    return !!err && (err.name === "QuotaExceededError" || err.code === 22);
  }

  /**
   * Listen for writes, in this tab and in other tabs of the same account.
   * @param {function(Array<string>, boolean): void} fn Called with (storeNames, fromOtherTab).
   * @returns {function(): void} Stops listening.
   */
  function onChange(fn) {
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  /**
   * Tell this tab's listeners that stores changed outside the usual write path (Google Drive sync merged
   * records in). Listeners see fromOtherTab = true, so features that keep their own copy read the
   * database again. Other tabs already heard about the writes themselves.
   * @param {Array<string>} stores
   */
  function announce(stores) {
    notify(stores, true);
  }

  AQ.db = {
    STORES: STORE_NAMES,
    announce: announce,
    open: open,
    /** @returns {boolean} True when a real IndexedDB database is open (false: memory only). */
    available: function () {
      return !!idb;
    },
    /** @returns {string|null} The database name, or null when there is none. */
    name: function () {
      return dbName;
    },
    get: get,
    getAll: getAll,
    keys: keys,
    byIndex: byIndex,
    indexKeys: indexKeys,
    put: put,
    del: del,
    replace: replace,
    writeAll: writeAll,
    exportAll: exportAll,
    preload: preload,
    initial: initial,
    setting: setting,
    setSetting: setSetting,
    persist: persist,
    forget: forget,
    isQuotaError: isQuotaError,
    onChange: onChange
  };
})();
