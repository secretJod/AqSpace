// Tests for js/ui/card-info.js: the info card sits above or below its card, never over it, inside the screen.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../js/ui/card-info.js");
const TEXTS = require("../js/ui/card-info-texts.js");

const VIEW = { w: 1440, h: 900 };
const TIP = { w: 280, h: 60 };
const rect = (top, left, h, w) => ({ top, left, bottom: top + h, right: left + w });

test("goes above the card when there is room", () => {
  const card = rect(300, 100, 200, 400);
  const p = C.place(card, TIP, VIEW);
  assert.equal(p.side, "above");
  assert.ok(p.top + TIP.h <= card.top);
  assert.equal(p.left, 100);
});

test("flips below a card at the top of the screen", () => {
  const card = rect(20, 100, 200, 400);
  const p = C.place(card, TIP, VIEW);
  assert.equal(p.side, "below");
  assert.ok(p.top >= card.bottom);
});

test("stays inside a 390px phone screen", () => {
  const card = rect(200, 300, 100, 80);
  const p = C.place(card, TIP, { w: 390, h: 844 });
  assert.ok(p.left >= C.MARGIN);
  assert.ok(p.left + TIP.w <= 390 - C.MARGIN);
});

test("a card taller than the screen gets the info card under its heading", () => {
  const card = rect(10, 0, 1200, 400);
  const help = rect(40, 220, 18, 18);
  const p = C.place(card, TIP, VIEW, help);
  assert.equal(p.top, help.bottom + C.GAP);
  assert.equal(p.left, 220);
});

test("every card text is short, plain and has a selector", () => {
  assert.ok(TEXTS.length > 20);
  for (const t of TEXTS) {
    assert.ok(t.selector, "selector missing");
    assert.ok(t.text.length <= 130, "too long: " + t.text);
    assert.ok(t.text.split(/[.!?](\s|$)/).filter((s) => s && s.trim()).length <= 2, "over two sentences: " + t.text);
  }
});

test("entryFor picks the first matching entry and skips unsupported selectors", () => {
  const node = {
    matches: (s) => {
      if (s === ":bad(") throw new Error("unsupported");
      return s === ".b";
    }
  };
  const list = [{ selector: ":bad(" }, { selector: ".a" }, { selector: ".b", text: "B" }];
  assert.equal(C.entryFor(node, list).text, "B");
  assert.equal(C.entryFor(node, [{ selector: ".a" }]), null);
});
