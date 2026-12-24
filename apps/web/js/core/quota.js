/* =====================================================================================================
   quota.js - reading the server's free daily AI limits (AQ.quota)

   What this file does:
     AI work that runs on the AQspace server's own key is limited per user and per task (notes, smart
     arrange, assistant). When a user's daily allowance is used up the API answers
       429 { error, code: "server_quota_exhausted", task, retryAfterSec }
     and GET /api/v1/ai/quota reports what is left. This file holds the pure helpers that turn those
     replies into words: recognising the error, formatting the wait, and summarising one task's allowance.
     It never calls the server and never touches the page, so node:test can check it (test/quota.test.js).

   How it fits:
     Loaded by boot.js after util.js. ai-keys.js (the "free uses are gone" dialog), notes-jobs.js,
     smart-arrange.js, ai-assistant.js and settings-view.js (the "Free daily usage" panel) use it.
     A quota error must never be retried automatically: waiting cannot make it pass sooner.

   Public API:
     AQ.quota.CODE                           -> "server_quota_exhausted"
     AQ.quota.isExhausted(status, json)      -> boolean
     AQ.quota.formatWait(sec)                -> "in about 3 hours" | "in 12 minutes" | "in a moment" | ...
     AQ.quota.exhaustedText(json)            -> one sentence for the user
     AQ.quota.taskLine(entry)                -> {unlimited, text}   one row of the Settings panel

   Start reading at:
     `formatWait()`. Next file: core/store.js.
   ===================================================================================================== */
/* global module */ // present only when Node loads this file for the tests
(function (root) {
  "use strict";

  var CODE = "server_quota_exhausted";
  var TASK_WORDS = { notes: "new notes", smart: "Smart arrange", assistant: "assistant questions" };

  /**
   * Whether an API reply is the "free daily uses are gone" answer.
   * @param {number} status HTTP status.
   * @param {*} json The parsed body (may be null).
   * @returns {boolean}
   */
  function isExhausted(status, json) {
    return status === 429 && !!json && json.code === CODE;
  }

  function plural(n, word) {
    return n + " " + word + (n === 1 ? "" : "s");
  }

  /**
   * A short, friendly "when" for a wait in seconds, rounded the way a person would say it.
   * @param {*} sec Seconds until the next free use. Missing or invalid values give "later today".
   * @returns {string} e.g. "in a moment", "in 5 minutes", "in about 2 hours", "in 1 hour 30 minutes".
   */
  function formatWait(sec) {
    var s = Number(sec);
    if (!isFinite(s) || s < 0) return "later today";
    if (s < 45) return "in a moment";
    var min = Math.round(s / 60);
    if (min < 1) min = 1;
    if (min < 60) return "in " + plural(min, "minute");
    var h = Math.floor(min / 60);
    var m = min % 60;
    if (h >= 3) return "in about " + plural(Math.round(min / 60), "hour");
    if (m === 0) return "in " + plural(h, "hour");
    return "in " + plural(h, "hour") + " " + plural(m, "minute");
  }

  /**
   * The message shown when a request hit the daily limit.
   * @param {{task?: string, retryAfterSec?: number}|null} json The 429 body.
   * @returns {string}
   */
  function exhaustedText(json) {
    var j = json || {};
    var what = TASK_WORDS[j.task] || "AI requests";
    return (
      "You have used today's free " +
      what +
      ". The next free one is ready " +
      formatWait(j.retryAfterSec) +
      ". Add your own free Gemini key to keep going without limits."
    );
  }

  /**
   * One task's allowance from GET /api/v1/ai/quota, as a line of text.
   * A task with no limit reports capacity 0 or remaining null; it is shown as "No daily limit".
   * @param {{remaining?: number|null, capacity?: number, nextTokenInSec?: number}|null} entry
   * @returns {{unlimited: boolean, text: string}}
   */
  function taskLine(entry) {
    var e = entry || {};
    var cap = Number(e.capacity);
    var left = e.remaining;
    if (!isFinite(cap) || cap <= 0 || left === null || left === undefined || !isFinite(Number(left)))
      return { unlimited: true, text: "No daily limit" };
    left = Math.max(0, Math.min(cap, Math.floor(Number(left))));
    var text = left + " of " + cap + " left today";
    if (left < cap && isFinite(Number(e.nextTokenInSec))) text += " · next free use " + formatWait(e.nextTokenInSec);
    return { unlimited: false, text: text };
  }

  var api = {
    CODE: CODE,
    isExhausted: isExhausted,
    formatWait: formatWait,
    exhaustedText: exhaustedText,
    taskLine: taskLine
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.AQ = root.AQ || {};
    root.AQ.quota = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
