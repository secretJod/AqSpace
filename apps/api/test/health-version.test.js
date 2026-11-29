/* health-version.test.js - release identity on GET /api/v1/health and its env fallbacks. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startApp, startMockPython } from "./helpers.js";
import { appVersion, gitCommit } from "../src/config/app-version.js";

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("app version and commit: env first, then package.json and git", () => {
  assert.equal(appVersion({ APP_VERSION: "9.9.9" }), "9.9.9");
  assert.equal(appVersion({}), pkg.version);
  assert.equal(gitCommit({ GIT_COMMIT: "0123456789abcdef0123" }), "0123456789ab");
  assert.match(gitCommit({}), /^([0-9a-f]{12}|unknown)$/);
});

test("health reports version, commit and notesFormat; deep adds worker identity and status", async () => {
  const py = await startMockPython();
  const t = await startApp({ py, overrides: { version: "0.5.0", commit: "a1b2c3d4e5f6" } });
  try {
    const r = await t.get("/api/v1/health");
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.version, "0.5.0");
    assert.equal(r.json.commit, "a1b2c3d4e5f6");
    assert.ok("notesFormat" in r.json);

    // The mock worker has no /api/health yet: identity is unknown, which is not a mismatch.
    const deep = await t.get("/api/v1/health?deep=1");
    assert.equal(deep.json.notesService, "ok");
    assert.deepEqual(deep.json.worker, { version: null, commit: null });
    assert.equal(deep.json.status, "ok");
  } finally {
    await t.close();
    await py.close();
  }
});
