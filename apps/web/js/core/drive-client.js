/* =====================================================================================================
   drive-client.js - Google sign-in for Drive and the few Drive calls sync needs (AQ.driveClient)

   What this file does:
     Talks to Google directly from the browser; the AQspace server never sees the token or the data.
       token     Google Identity Services token client, scope drive.appdata only (a hidden folder that
                 only AQspace can see, not the user's files). The access token lives in this closure:
                 never in storage, never sent to our API, gone with the page.
       files     find, download, create and update one file in the user's appDataFolder.

   Why a popup:
     Google only grants a token through its own popup, and browsers block popups that do not come from a
     click. So requestToken() must be called inside a click or key handler (drive-sync.js arranges that).

   How it fits:
     Loaded by index.html before drive-sync.js, its only caller. Uses AQ.gzip to pack and unpack the file.

   Errors:
     Every call rejects with an Error whose `code` is one of: "unavailable" (Google's script did not load),
     "denied" (the user said no or closed the popup), "auth" (the token expired or was revoked: ask again),
     "offline" (no network), "http" (any other Drive error; `status` holds the HTTP status).

   Start reading at:
     `requestToken()`, then `upload()`.
   ===================================================================================================== */
/* global google */ // Google Identity Services, added by load()
window.AQ = window.AQ || {};
(function () {
  "use strict";

  var GSI_SRC = "https://accounts.google.com/gsi/client";
  var SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  var FILES = "https://www.googleapis.com/drive/v3/files";
  var UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
  var FILE_FIELDS = "id,version,modifiedTime";

  var gsiPromise = null;
  var client = null;
  var clientFor = ""; // "clientId|email" the token client was made for
  var token = null; // { value, expiresAt }
  var pending = null; // { resolve, reject } of the requestToken() call waiting for the popup

  function fail(code, message, status) {
    var e = new Error(message);
    e.code = code;
    if (status) e.status = status;
    return e;
  }

  /**
   * Load Google's sign-in script once.
   * @returns {Promise<void>} Rejects with code "unavailable" when it cannot load (offline, blocked).
   */
  function load() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gsiPromise) return gsiPromise;
    gsiPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = GSI_SRC;
      s.async = true;
      s.onload = function () {
        if (window.google && google.accounts && google.accounts.oauth2) resolve();
        else reject(fail("unavailable", "Google sign-in did not start."));
      };
      s.onerror = function () {
        gsiPromise = null; // allow a later retry, for example after the network is back
        s.remove();
        reject(fail("unavailable", "Google sign-in could not be loaded."));
      };
      document.head.appendChild(s);
    });
    return gsiPromise;
  }

  /**
   * Prepare the token client. Must have resolved before requestToken() is called from a click.
   * @param {string} clientId The public OAuth client id from /api/v1/auth/status.
   * @param {string} email The signed-in user's email, so Google offers the right account.
   * @returns {Promise<void>}
   */
  function init(clientId, email) {
    return load().then(function () {
      var id = clientId + "|" + (email || "");
      if (client && clientFor === id) return;
      clientFor = id;
      client = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        login_hint: email || undefined,
        callback: function (resp) {
          var p = pending;
          pending = null;
          if (!p) return;
          var granted = resp && resp.access_token && google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE);
          if (!granted) {
            p.reject(fail("denied", "Google Drive access was not granted."));
            return;
          }
          token = { value: resp.access_token, expiresAt: Date.now() + (Number(resp.expires_in) || 3600) * 1000 };
          p.resolve();
        },
        error_callback: function () {
          var p = pending;
          pending = null;
          if (p) p.reject(fail("denied", "The Google window was closed."));
        }
      });
    });
  }

  /** @returns {boolean} True once init() has finished, so requestToken() can run inside a click. */
  function ready() {
    return !!client;
  }
  /** @returns {boolean} True while a token is held that has at least a minute left. */
  function hasToken() {
    return !!token && token.expiresAt - Date.now() > 60000;
  }

  /**
   * Ask Google for a token. Call it synchronously from a click or key handler (popup rules).
   * @param {boolean} [askAgain] True shows the consent screen even when the user agreed before.
   * @returns {Promise<void>} Rejects with code "denied" or "unavailable".
   */
  function requestToken(askAgain) {
    if (!client) return Promise.reject(fail("unavailable", "Google sign-in is not ready."));
    if (pending) pending.reject(fail("denied", "Replaced by a newer request."));
    return new Promise(function (resolve, reject) {
      pending = { resolve: resolve, reject: reject };
      client.requestAccessToken({ prompt: askAgain ? "consent" : "" });
    });
  }

  /**
   * Revoke the token so AQspace loses access to the Drive folder, and forget it. Never rejects.
   * @returns {Promise<void>}
   */
  function revoke() {
    var t = token;
    token = null;
    if (!t || !window.google || !google.accounts) return Promise.resolve();
    return new Promise(function (resolve) {
      google.accounts.oauth2.revoke(t.value, function () {
        resolve();
      });
    });
  }

  /* fetch with the token; maps network and auth failures to the error codes above */
  function call(method, url, body, headers) {
    if (!token) return Promise.reject(fail("auth", "Not connected to Google Drive."));
    var h = Object.assign({ Authorization: "Bearer " + token.value }, headers || {});
    return fetch(url, { method: method, headers: h, body: body, cache: "no-store" }).then(
      function (res) {
        if (res.status === 401) {
          token = null;
          throw fail("auth", "The Google Drive connection expired.", 401);
        }
        if (!res.ok) throw fail("http", "Google Drive answered with status " + res.status + ".", res.status);
        return res;
      },
      function () {
        throw fail("offline", "Google Drive could not be reached.");
      }
    );
  }

  /**
   * Find the sync file in the app-data folder.
   * @param {string} name File name.
   * @returns {Promise<{id: string, version: string, modifiedTime: string}|null>} null when there is none.
   */
  function find(name) {
    var q = "name = '" + name.replace(/'/g, "\\'") + "' and trashed = false";
    var url =
      FILES +
      "?spaces=appDataFolder&pageSize=10&orderBy=modifiedTime desc&fields=files(" +
      FILE_FIELDS +
      ")&q=" +
      encodeURIComponent(q);
    return call("GET", url)
      .then(function (res) {
        return res.json();
      })
      .then(function (j) {
        return (j && Array.isArray(j.files) && j.files[0]) || null;
      });
  }

  /**
   * File metadata only (cheap: used to see whether the file changed since it was read).
   * @param {string} id
   * @returns {Promise<{id: string, version: string, modifiedTime: string}>}
   */
  function meta(id) {
    return call("GET", FILES + "/" + encodeURIComponent(id) + "?fields=" + FILE_FIELDS).then(function (res) {
      return res.json();
    });
  }

  /**
   * Download and unpack a gzip JSON file.
   * @param {string} id
   * @returns {Promise<*>} The parsed JSON.
   */
  function download(id) {
    return call("GET", FILES + "/" + encodeURIComponent(id) + "?alt=media").then(function (res) {
      return res.blob().then(AQ.gzip.unpackJson);
    });
  }

  /**
   * Upload `value` as gzip JSON: creates the file when `id` is null, else replaces its content.
   * @param {string|null} id
   * @param {string} name File name (used when creating).
   * @param {*} value
   * @returns {Promise<{id: string, version: string, modifiedTime: string}>} The file after the upload.
   */
  function upload(id, name, value) {
    return AQ.gzip.packJson(value).then(function (blob) {
      if (id)
        return call("PATCH", UPLOAD + "/" + encodeURIComponent(id) + "?uploadType=media&fields=" + FILE_FIELDS, blob, {
          "Content-Type": "application/gzip"
        }).then(function (res) {
          return res.json();
        });
      var boundary = "aqspace" + Math.random().toString(16).slice(2);
      var metaJson = JSON.stringify({ name: name, parents: ["appDataFolder"], mimeType: "application/gzip" });
      var body = new Blob([
        "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + metaJson + "\r\n",
        "--" + boundary + "\r\nContent-Type: application/gzip\r\n\r\n",
        blob,
        "\r\n--" + boundary + "--"
      ]);
      return call("POST", UPLOAD + "?uploadType=multipart&fields=" + FILE_FIELDS, body, {
        "Content-Type": "multipart/related; boundary=" + boundary
      }).then(function (res) {
        return res.json();
      });
    });
  }

  AQ.driveClient = {
    init: init,
    ready: ready,
    hasToken: hasToken,
    requestToken: requestToken,
    revoke: revoke,
    find: find,
    meta: meta,
    download: download,
    upload: upload
  };
})();
