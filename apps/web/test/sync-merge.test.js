// Tests for js/core/sync-merge.js: how this browser's data and the Drive copy are merged.
// Run with `npm test` in apps/web (node:test, no browser needed: the merge code is pure).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../js/core/sync-merge.js");

const NOW = Date.parse("2026-12-09T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const KEY = "a".repeat(64);

function doc(data, tombstones) {
  return M.buildDoc(data, tombstones || [], { account: "42", now: NOW });
}
function pl(id, updatedAt, title) {
  return { id: id, title: title || id, videos: [], videoIds: [], updatedAt: new Date(updatedAt).toISOString() };
}
function merge(local, remote, keys) {
  return M.merge(local, remote, { now: NOW, keys: keys || "keep" });
}

test("a brand-new device takes everything from Drive", () => {
  const remote = doc({
    playlists: [pl("p1", NOW - DAY)],
    progress: [{ videoId: "dQw4w9WgXcQ", positionSec: 30, updatedAt: NOW - DAY }],
    notes: [],
    settings: [{ name: "taskProviders", value: { notes: "gemini" }, updatedAt: NOW - DAY }]
  });
  const r = merge(doc({}), remote);
  assert.equal(r.put.playlists.length, 1);
  assert.equal(r.put.progress.length, 1);
  assert.deepEqual(r.put.settings[0].value, { notes: "gemini" });
  assert.equal(r.localChanged, true);
  assert.equal(r.remoteChanged, false);
});

test("the newer copy of a record wins, in both directions", () => {
  const local = doc({ playlists: [pl("p1", NOW - DAY, "local newer"), pl("p2", NOW - 3 * DAY, "local older")] });
  const remote = doc({ playlists: [pl("p1", NOW - 2 * DAY, "remote older"), pl("p2", NOW - DAY, "remote newer")] });
  const r = merge(local, remote);
  const titles = Object.fromEntries(r.doc.playlists.map((p) => [p.id, p.title]));
  assert.deepEqual(titles, { p1: "local newer", p2: "remote newer" });
  assert.deepEqual(
    r.put.playlists.map((p) => p.title),
    ["remote newer"]
  );
  assert.equal(r.remoteChanged, true);
});

test("a deletion on another device removes the record here", () => {
  const local = doc({ playlists: [pl("p1", NOW - 2 * DAY)] });
  const remote = doc({ playlists: [] }, [{ store: "playlists", key: "p1", deletedAt: NOW - DAY }]);
  const r = merge(local, remote);
  assert.deepEqual(r.del.playlists, ["p1"]);
  assert.equal(r.doc.playlists.length, 0);
  assert.equal(r.doc.tombstones.length, 1);
});

test("a record edited after it was deleted elsewhere comes back", () => {
  const local = doc({ playlists: [pl("p1", NOW - DAY)] });
  const remote = doc({ playlists: [] }, [{ store: "playlists", key: "p1", deletedAt: NOW - 2 * DAY }]);
  const r = merge(local, remote);
  assert.equal(r.doc.playlists.length, 1);
  assert.equal(r.doc.tombstones.length, 0);
  assert.equal(r.del.playlists, undefined);
});

test("tombstones older than 90 days are dropped", () => {
  const remote = doc({}, [{ store: "progress", key: "dQw4w9WgXcQ", deletedAt: NOW - 91 * DAY }]);
  const r = merge(doc({}), remote);
  assert.equal(r.doc.tombstones.length, 0);
});

test("cached notes travel as a reference and come back as a stub", () => {
  const full = {
    videoId: "dQw4w9WgXcQ",
    language: "en",
    cacheKey: KEY,
    formatVersion: "1",
    notes: { meta: { title: "Lecture 1" }, sections: [] },
    origin: "cache",
    savedAt: NOW - DAY
  };
  const pushed = merge(doc({ notes: [full] }), null).doc.notes[0];
  assert.equal(pushed.notes, undefined);
  assert.equal(pushed.title, "Lecture 1");
  assert.equal(pushed.cacheKey, KEY);

  const restored = merge(doc({}), merge(doc({ notes: [full] }), null).doc).put.notes[0];
  assert.equal(restored.notes, null);
  assert.equal(restored.cacheKey, KEY);
  assert.equal(restored.savedAt, NOW - DAY);
});

test("notes that exist only in this browser travel in full", () => {
  const priv = {
    videoId: "dQw4w9WgXcQ",
    language: "en",
    cacheKey: null,
    notes: { sections: [{ title: "x" }] },
    origin: "private",
    savedAt: NOW
  };
  const r = merge(doc({ notes: [priv] }), null);
  assert.deepEqual(r.doc.notes[0].notes, priv.notes);
});

test("the same data on both sides changes nothing", () => {
  const data = { playlists: [pl("p1", NOW - DAY)], progress: [{ videoId: "dQw4w9WgXcQ", updatedAt: NOW }] };
  const r = merge(doc(data), doc(data));
  assert.equal(r.localChanged, false);
  assert.equal(r.remoteChanged, false);
});

test("AI keys stay out of the merge unless the user syncs them", () => {
  const remote = doc({ aiKeys: [{ provider: "groq", key: "k", updatedAt: NOW }] });
  const keep = merge(doc({}), remote, "keep");
  assert.equal(keep.put.aiKeys, undefined);
  assert.equal(keep.doc.aiKeys.length, 1);
  assert.equal(keep.remoteChanged, false);

  const strip = merge(doc({}), remote, "strip");
  assert.equal(strip.doc.aiKeys, undefined);
  assert.equal(strip.remoteChanged, true);

  const sync = merge(doc({ aiKeys: [] }), remote, "sync");
  assert.equal(sync.put.aiKeys.length, 1);
});

test("deletions() records the keys that disappeared", () => {
  const t = M.deletions({ playlists: ["a", "b"], settings: ["x"] }, { playlists: ["a"] }, NOW);
  assert.deepEqual(t, [{ store: "playlists", key: "b", deletedAt: NOW }]);
});

test("a document from another app is treated as empty", () => {
  const r = merge(doc({ playlists: [pl("p1", NOW)] }), { schema: "other" });
  assert.equal(r.remoteChanged, true);
  assert.equal(r.doc.playlists.length, 1);
});

function sticky(id, updated, title) {
  const at = new Date(updated).toISOString();
  return { id: id, title: title || id, text: "", color: "yellow", pinned: false, created: at, updated: at };
}

test("sticky notes travel in the sync document and the newer copy wins", () => {
  const local = doc({ sticky: [sticky("n1", NOW - DAY, "local newer"), sticky("n2", NOW - 3 * DAY, "local older")] });
  const remote = doc({ sticky: [sticky("n2", NOW - DAY, "remote newer"), sticky("n3", NOW - DAY, "only remote")] });
  const r = merge(local, remote);
  const titles = Object.fromEntries(r.doc.sticky.map((n) => [n.id, n.title]));
  assert.deepEqual(titles, { n1: "local newer", n2: "remote newer", n3: "only remote" });
  assert.deepEqual(r.put.sticky.map((n) => n.id).sort(), ["n2", "n3"]);
  assert.equal(r.remoteChanged, true);
});

test("a sticky note deleted on another device is removed here, unless edited after", () => {
  const local = doc({ sticky: [sticky("n1", NOW - 2 * DAY), sticky("n2", NOW - DAY)] });
  const remote = doc({}, [
    { store: "sticky", key: "n1", deletedAt: NOW - DAY },
    { store: "sticky", key: "n2", deletedAt: NOW - 2 * DAY }
  ]);
  const r = merge(local, remote);
  assert.deepEqual(r.del.sticky, ["n1"]);
  assert.deepEqual(
    r.doc.sticky.map((n) => n.id),
    ["n2"]
  );
});

test("goals merge by their last edit, and old goals without one use their creation time", () => {
  const created = new Date(NOW - 5 * DAY).toISOString();
  const oldGoal = { id: "g1", type: "checklist", title: "old", created: created, done: false, items: [] };
  const edited = Object.assign({}, oldGoal, { title: "edited", updated: new Date(NOW - DAY).toISOString() });
  const r = merge(doc({ goals: [oldGoal] }), doc({ goals: [edited] }));
  assert.equal(r.doc.goals[0].title, "edited");
  assert.equal(r.put.goals[0].title, "edited");

  const gone = merge(doc({ goals: [oldGoal] }), doc({}, [{ store: "goals", key: "g1", deletedAt: NOW - DAY }]));
  assert.deepEqual(gone.del.goals, ["g1"]);
});

test("a Drive document from before sticky notes and goals were synced keeps the local ones", () => {
  const remote = doc({ playlists: [pl("p1", NOW - DAY)] });
  delete remote.sticky;
  delete remote.goals;
  const r = merge(doc({ playlists: [pl("p1", NOW - DAY)], sticky: [sticky("n1", NOW)] }), remote);
  assert.equal(r.doc.sticky.length, 1);
  assert.equal(r.put.sticky, undefined);
  assert.equal(r.remoteChanged, true);
});

test("deletions() ignores a store that was not read this time", () => {
  assert.deepEqual(M.deletions({ sticky: ["n1"] }, { playlists: [] }, NOW), []);
  assert.deepEqual(M.deletions({ sticky: ["n1"] }, { sticky: [] }, NOW), [
    { store: "sticky", key: "n1", deletedAt: NOW }
  ]);
});
