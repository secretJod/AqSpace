// Tests for the public host allow-list in middleware/local-only.js (PUBLIC_HOSTS).
import test from "node:test";
import assert from "node:assert/strict";
import { publicHostMatcher } from "../src/middleware/local-only.js";

test("only the exact listed public host names are accepted", () => {
  const ok = publicHostMatcher(" aqspace.shares.zrok.io , example.org:8443 ");
  assert.equal(ok("aqspace.shares.zrok.io"), true);
  assert.equal(ok("AQSPACE.shares.zrok.io"), true);
  assert.equal(ok("aqspace.shares.zrok.io:443"), true);
  assert.equal(ok("example.org:8443"), true);
  assert.equal(ok("evil.shares.zrok.io"), false);
  assert.equal(ok("aqspace.shares.zrok.io.evil.com"), false);
  assert.equal(ok(""), false);
});

test("an empty list accepts nothing", () => {
  const ok = publicHostMatcher("");
  assert.equal(ok("aqspace.shares.zrok.io"), false);
  assert.equal(ok("localhost"), false);
});
