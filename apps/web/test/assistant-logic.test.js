// Tests for js/features/ai/assistant-logic.js: choosing notes for a question and parsing answers.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../js/features/ai/assistant-logic.js");

function note(id, title, sections) {
  return { videoId: id, title, notes: { sections: (sections || []).map((t) => ({ title: t })) } };
}

test("pickRelevant keeps everything when there are few notes", () => {
  const items = [note("a", "One"), note("b", "Two")];
  assert.deepEqual(L.pickRelevant("anything", items, 20), { picked: items, total: 2 });
});

test("pickRelevant prefers notes whose title or headings match the question", () => {
  const items = [];
  for (let i = 0; i < 25; i++) items.push(note("v" + i, "Lecture " + i, ["Intro"]));
  items[22] = note("v22", "Python decorators", ["Closures"]);
  items[23] = note("v23", "Lecture 23", ["How decorators work"]);
  const r = L.pickRelevant("What are Python decorators?", items, 20);
  assert.equal(r.total, 25);
  assert.equal(r.picked.length, 20);
  assert.equal(r.picked[0].videoId, "v22");
  assert.equal(r.picked[1].videoId, "v23");
  assert.equal(r.picked[2].videoId, "v0"); // ties keep playlist order
});

test("pickRelevant matches simple plurals", () => {
  const items = [];
  for (let i = 0; i < 21; i++) items.push(note("v" + i, "Lecture " + i));
  items[20] = note("v20", "Neural network basics");
  assert.equal(L.pickRelevant("neural networks", items, 1).picked[0].videoId, "v20");
});

test("parseInline reads bold and code spans of any backtick length", () => {
  assert.deepEqual(L.parseInline("use **this** and `x()`"), [
    { type: "text", text: "use " },
    { type: "strong", text: "this" },
    { type: "text", text: " and " },
    { type: "code", text: "x()" }
  ]);
  assert.deepEqual(L.parseInline("``a `b` c``"), [{ type: "code", text: "a `b` c" }]);
  assert.deepEqual(L.parseInline("a lone ` tick"), [{ type: "text", text: "a lone ` tick" }]);
});

test("parseMarkdown builds code blocks, including the two-backtick fence models write", () => {
  const b = L.parseMarkdown("Here:\n``python\nprint('hi')\n``\nDone");
  assert.deepEqual(
    b.map((x) => x.type),
    ["p", "code", "p"]
  );
  assert.equal(b[1].lang, "python");
  assert.equal(b[1].text, "print('hi')");
  const c = L.parseMarkdown("```js\nlet a = 1;\n\nlet b = 2;\n```");
  assert.equal(c.length, 1);
  assert.equal(c[0].text, "let a = 1;\n\nlet b = 2;");
});

test("parseMarkdown keeps an unclosed fence to the end and handles lists and headings", () => {
  const b = L.parseMarkdown("# Title\n- one\n- **two**\n1. first\n```\ncode");
  assert.deepEqual(
    b.map((x) => x.type),
    ["h", "ul", "ol", "code"]
  );
  assert.equal(b[1].items.length, 2);
  assert.equal(b[3].text, "code");
});

test("parseMarkdown never turns markup into anything but text", () => {
  const b = L.parseMarkdown("<img src=x onerror=alert(1)> [link](http://x)");
  assert.deepEqual(b, [{ type: "p", runs: [{ type: "text", text: "<img src=x onerror=alert(1)> [link](http://x)" }] }]);
});

test("inline code that starts with a language word becomes a code block with that language", () => {
  const b = L.parseMarkdown("Try this: ``python guess_count = 0 while guess_count < 3: guess_count += 1`` and run it.");
  assert.deepEqual(
    b.map((x) => x.type),
    ["p", "code", "p"]
  );
  assert.equal(b[1].lang, "python");
  assert.equal(b[1].text, "guess_count = 0 while guess_count < 3: guess_count += 1");
  assert.deepEqual(b[0].runs, [{ type: "text", text: "Try this: " }]);
});

test("long statement-like inline code becomes a block, short code and plain words stay inline", () => {
  const long = "for (let i = 0; i < items.length; i++) { total += items[i].price * items[i].qty; }";
  assert.deepEqual(L.inlineCodeBlock(long), { lang: "", text: long });
  assert.equal(L.inlineCodeBlock("x = 1"), null);
  assert.equal(L.inlineCodeBlock("python"), null);
  assert.equal(L.inlineCodeBlock("python is a language"), null);
  assert.equal(L.inlineCodeBlock("go"), null);
  assert.deepEqual(L.inlineCodeBlock("js let a = [1, 2]"), { lang: "js", text: "let a = [1, 2]" });

  const b = L.parseMarkdown("Call `len(x)` here.");
  assert.deepEqual(
    b.map((x) => x.type),
    ["p"]
  );
});

test("a lifted code block keeps markup as plain text", () => {
  const b = L.parseMarkdown("`html <img src=x onerror=alert(1)>`");
  assert.deepEqual(b, [{ type: "code", lang: "html", text: "<img src=x onerror=alert(1)>" }]);
});
