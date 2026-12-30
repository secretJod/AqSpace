// Tests for js/core/routes.js: the app opens on the dashboard and every screen keeps its address.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../js/core/routes.js");

test("an empty address, #/ and #/dashboard open the dashboard", () => {
  for (const h of ["", "#", "#/", "#/dashboard", "#/dashboard/"]) assert.deepEqual(R.parse(h), { name: "dashboard" });
});

test("unknown addresses fall back to the dashboard", () => {
  assert.deepEqual(R.parse("#/nope"), { name: "dashboard" });
  assert.deepEqual(R.parse("#/playlist/BAD ID"), { name: "dashboard" });
});

test("the playlists list has its own address", () => {
  assert.deepEqual(R.parse(R.PLAYLISTS), { name: "playlists" });
});

test("playlist and notes deep links keep working", () => {
  assert.deepEqual(R.parse(R.playlist("abc-1")), { name: "playlist", id: "abc-1", notes: null });
  assert.deepEqual(R.parse("#/playlist/abc-1/notes/dQw4w9WgXcQ?t=42"), {
    name: "playlist",
    id: "abc-1",
    notes: "dQw4w9WgXcQ"
  });
});

test("the other screens keep their addresses", () => {
  for (const n of ["ai", "goals", "settings"]) assert.equal(R.parse("#/" + n).name, n);
});
