/* =====================================================================================================
   assistant-logic.js - the pure parts of the AI tab (AQ.assistantLogic)

   What this file does:
     1. pickRelevant(): the worker reads at most MAX_NOTES notes per question, so when the user has more,
        this picks the ones most likely to hold the answer with a quick local score: question words found in
        the lecture title, its section headings and its glossary terms. No network, no model.
     2. parseMarkdown(): splits a model answer into blocks (paragraphs, headings, lists, code blocks) and
        inline runs (text, bold, code) as plain data. ai-assistant.js turns them into DOM nodes with
        textContent, so model text never becomes HTML. Links stay plain text on purpose.
     Nothing here touches the page or storage, so node:test checks it (test/assistant-logic.test.js).

   How it fits:
     Loaded by boot.js before ai-assistant.js, which is its only caller.

   Public API:
     AQ.assistantLogic.MAX_NOTES                          -> 20
     AQ.assistantLogic.pickRelevant(question, items, max) -> { picked, total }
     AQ.assistantLogic.parseInline(text)                  -> [{type: "text"|"strong"|"code", text}]
     AQ.assistantLogic.inlineCodeBlock(text)              -> {lang, text} | null
     AQ.assistantLogic.parseMarkdown(md)                  -> [{type: "p"|"h", runs} | {type: "ul"|"ol", items: [runs]}
                                                              | {type: "code", lang, text}]
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  /** The worker accepts at most this many notes with one question. */
  var MAX_NOTES = 20;

  var STOP = {};
  (
    "a an and are as at be but by can do does for from how i in is it its me my of on or so that the this " +
    "to was what when where which who why will with you your about explain tell give show between vs"
  )
    .split(" ")
    .forEach(function (w) {
      STOP[w] = true;
    });

  /** Lower-case words of 2+ letters or digits, without common filler words. */
  function words(text) {
    return (
      String(text || "")
        .toLowerCase()
        .match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]{2,}/g) || []
    ).filter(function (w) {
      return w.length > 1 && !STOP[w];
    });
  }

  // "networks" should match "network": compare on a crude stem.
  function stem(w) {
    return w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w;
  }

  function stems(text) {
    var out = {};
    words(text).forEach(function (w) {
      out[stem(w)] = true;
    });
    return out;
  }

  function headings(notes) {
    var out = [];
    if (!notes || typeof notes !== "object") return out;
    (Array.isArray(notes.sections) ? notes.sections : []).forEach(function (s) {
      if (s && typeof s === "object") out.push(s.title || s.heading || "");
    });
    (Array.isArray(notes.glossary) ? notes.glossary : []).forEach(function (g) {
      if (g && typeof g === "object") out.push(g.term || "");
    });
    return out.join(" ");
  }

  /** Relevance of one note: title words count 3, heading and glossary words 1. */
  function score(qStems, item) {
    var t = stems(item.title),
      h = stems(headings(item.notes)),
      s = 0;
    Object.keys(qStems).forEach(function (w) {
      if (t[w]) s += 3;
      if (h[w]) s += 1;
    });
    return s;
  }

  /**
   * Picks at most `max` notes for a question, best match first. Ties keep the original (playlist) order, so
   * a question with no matching words still gets the first lectures.
   * @param {string} question
   * @param {Array<{videoId:string,title:string,notes:object}>} items
   * @param {number} [max]
   * @returns {{picked: Array, total: number}}
   */
  function pickRelevant(question, items, max) {
    var list = Array.isArray(items) ? items : [];
    max = max > 0 ? max : MAX_NOTES;
    if (list.length <= max) return { picked: list.slice(), total: list.length };
    var q = stems(question);
    var ranked = list
      .map(function (item, i) {
        return { item: item, i: i, s: score(q, item) };
      })
      .sort(function (a, b) {
        return b.s - a.s || a.i - b.i;
      });
    return {
      picked: ranked.slice(0, max).map(function (r) {
        return r.item;
      }),
      total: list.length
    };
  }

  /**
   * Inline runs: **bold** and `code`. A code span opens and closes with the same number of backticks
   * (``a `b` c``), as in Markdown. A backtick run with no partner stays plain text.
   * @param {string} text
   * @returns {Array<{type:string,text:string}>}
   */
  function parseInline(text) {
    var s = String(text || ""),
      out = [],
      buf = "",
      i = 0;
    function push(type, t) {
      if (buf) out.push({ type: "text", text: buf });
      buf = "";
      out.push({ type: type, text: t });
    }
    while (i < s.length) {
      if (s[i] === "`") {
        var j = i;
        while (s[j] === "`") j++;
        var fence = s.slice(i, j);
        var end = s.indexOf(fence, j);
        // the closing run must be exactly as long as the opening one
        while (end !== -1 && s[end + fence.length] === "`") end = s.indexOf(fence, end + fence.length + 1);
        if (end !== -1 && end > j) {
          var code = s.slice(j, end);
          if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
          push("code", code);
          i = end + fence.length;
          continue;
        }
        buf += fence;
        i = j;
        continue;
      }
      if (s[i] === "*" && s[i + 1] === "*") {
        var close = s.indexOf("**", i + 2);
        if (close > i + 2) {
          push("strong", s.slice(i + 2, close));
          i = close + 2;
          continue;
        }
      }
      buf += s[i];
      i++;
    }
    if (buf) out.push({ type: "text", text: buf });
    return out;
  }

  // A code fence: ``` or ~~~ (3 or more) with an optional language. Models sometimes write only two
  // backticks before the language ("``python"), which is treated as a fence too.
  var FENCE_RE = /^\s*(`{3,}|~{3,}|``(?=[A-Za-z]))\s*([A-Za-z0-9_+#.-]*)\s*$/;

  // Language words a model puts in front of one-line code ("`python x = 1`"), lower case.
  var CODE_LANGS = [
    "python",
    "py",
    "javascript",
    "js",
    "typescript",
    "ts",
    "java",
    "c",
    "cpp",
    "c++",
    "csharp",
    "cs",
    "go",
    "rust",
    "ruby",
    "php",
    "sql",
    "bash",
    "sh",
    "shell",
    "kotlin",
    "swift",
    "html",
    "css",
    "json",
    "r"
  ];
  var LONG_CODE = 60; // longer inline code that reads like a statement is shown as a block

  /**
   * Whether an inline code span is really a code block squeezed onto one line, and if so its language and
   * code. Two cases: it starts with a known language word followed by code ("python guess = 0 while ..."),
   * or it is longer than LONG_CODE characters and looks like a statement (has = ; ( or {).
   * @param {string} text The code span's text.
   * @returns {{lang: string, text: string}|null} null when it should stay inline.
   */
  function inlineCodeBlock(text) {
    var s = String(text || "").trim();
    var m = /^([A-Za-z+#]+)\s+([A-Za-z_$#"'([{@.<\d][\s\S]*)$/.exec(s);
    if (m && CODE_LANGS.indexOf(m[1].toLowerCase()) >= 0 && /[=(){}[\];:<>]/.test(m[2]))
      return { lang: m[1].toLowerCase(), text: m[2] };
    if (s.length > LONG_CODE && /\s/.test(s) && /[=;({]/.test(s)) return { lang: "", text: s };
    return null;
  }

  /**
   * Paragraph runs as blocks: one paragraph, or paragraphs around the code spans inlineCodeBlock() lifts
   * out as code blocks.
   * @param {Array<{type:string,text:string}>} runs
   * @returns {Array<object>}
   */
  function paragraphBlocks(runs) {
    var out = [],
      cur = [];
    function flush() {
      var keep = cur.filter(function (r) {
        return r.type !== "text" || r.text.trim();
      });
      if (keep.length) out.push({ type: "p", runs: cur });
      cur = [];
    }
    runs.forEach(function (r) {
      var block = r.type === "code" ? inlineCodeBlock(r.text) : null;
      if (!block) return cur.push(r);
      flush();
      out.push({ type: "code", lang: block.lang, text: block.text });
    });
    flush();
    return out;
  }

  /**
   * Blocks of a short markdown answer. Supported: paragraphs, "# " headings, "- "/"* " and "1. " lists,
   * fenced code blocks (an unclosed fence runs to the end), **bold** and `code`. Inline code that is
   * really a one-line code block (see inlineCodeBlock) becomes a code block of its own.
   * @param {string} md
   * @returns {Array<object>}
   */
  function parseMarkdown(md) {
    var lines = String(md || "")
      .replace(/\r\n?/g, "\n")
      .split("\n");
    var blocks = [],
      para = [],
      list = null,
      code = null;
    function flushPara() {
      if (para.length) blocks.push.apply(blocks, paragraphBlocks(parseInline(para.join(" "))));
      para = [];
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (code) {
        var closeRe = code.fence[0] === "~" ? /^\s*~{3,}\s*$/ : /^\s*`{2,}\s*$/;
        if (closeRe.test(line)) code = null;
        else code.lines.push(line);
        continue;
      }
      var f = FENCE_RE.exec(line);
      if (f) {
        flushPara();
        list = null;
        code = { type: "code", lang: f[2] || "", fence: f[1], lines: [] };
        blocks.push(code);
        continue;
      }
      var ul = /^\s*[-*]\s+(.*)$/.exec(line),
        ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (ul || ol) {
        flushPara();
        var tag = ul ? "ul" : "ol";
        if (!list || list.type !== tag) {
          list = { type: tag, items: [] };
          blocks.push(list);
        }
        list.items.push(parseInline((ul || ol)[1]));
        continue;
      }
      list = null;
      if (!line.trim()) {
        flushPara();
        continue;
      }
      var h = /^\s*#{1,6}\s+(.*)$/.exec(line);
      if (h) {
        flushPara();
        blocks.push({ type: "h", runs: parseInline(h[1]) });
        continue;
      }
      para.push(line.trim());
    }
    flushPara();
    return blocks.map(function (b) {
      return b.type === "code" && b.lines ? { type: "code", lang: b.lang, text: b.lines.join("\n") } : b;
    });
  }

  var api = {
    MAX_NOTES: MAX_NOTES,
    pickRelevant: pickRelevant,
    parseInline: parseInline,
    inlineCodeBlock: inlineCodeBlock,
    parseMarkdown: parseMarkdown
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.assistantLogic = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
