/* =====================================================================================================
   routes.js - reads the address (#/...) into a route (AQ.routes)

   What this file does:
     Turns location.hash into { name, id?, notes? } and holds the addresses other files link to. The app
     opens on the dashboard: an empty hash, "#/" and any unknown address all show it, so old bookmarks to
     "#/" never land on a blank page. The playlists list has its own address, "#/playlists".
     Pure: no storage, no DOM, so node:test checks it (test/routes.test.js).

   How it fits:
     Loaded by boot.js just before app.js, which calls `parse()` on every hashchange.

   Public API:
     AQ.routes.HOME                  -> "#/dashboard" (where the logo points)
     AQ.routes.PLAYLISTS             -> "#/playlists"
     AQ.routes.playlist(id)          -> "#/playlist/<id>"
     AQ.routes.parse(hash)           -> { name: "dashboard"|"playlists"|"playlist"|"ai"|"goals"|"settings", id?, notes? }
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var HOME = "#/dashboard";
  var PLAYLISTS = "#/playlists";

  function playlist(id) {
    return "#/playlist/" + id;
  }

  // The id patterns match the store's playlist ids and YouTube video ids, so a hand-typed address can
  // never reach the screens with anything else.
  function parse(hash) {
    var h = hash || "";
    var m = /^#\/playlist\/([a-z0-9-]{1,48})(?:\/notes\/([A-Za-z0-9_-]{11}))?\/?(?:\?t=(\d{1,6}))?$/.exec(h);
    if (m) return { name: "playlist", id: m[1], notes: m[2] || null };
    var t = /^#\/(dashboard|playlists|ai|goals|settings)\/?$/.exec(h);
    return t ? { name: t[1] } : { name: "dashboard" };
  }

  var api = { HOME: HOME, PLAYLISTS: PLAYLISTS, playlist: playlist, parse: parse };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.routes = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
