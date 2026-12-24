/* assistant.js - /api/v1/ai/ask : ask a question and get an answer from your own notes, with links to the lectures.

   What:  POST /ai/ask {question, provider?, model?, context: [{videoId, title, notes, playlistId?}]} + X-AQ-AI-Key
          -> {answer, found, citations, usedNotes, provider}
          The notes live in the user's browser, which sends the ones it wants searched (body up to 2 MB).
   Safety: heavy rate limit (each call spends the user's provider quota); answers are never cached;
          the question and the notes are never logged.
   How it fits: mounted in routes/index.js BEFORE the shared JSON parser, because it needs its own 2 MB limit.
          The logic lives in services/assistant-service.js.
   Read next: services/assistant-service.js */
import express, { Router } from "express";
import { readAiKeys } from "../utils/ai-key-headers.js";

/** Body limit for a question with the notes to search (a notes JSON is roughly 50-300 KB). */
const ASK_BODY_LIMIT = "2mb";

/**
 * @param {object} assistant  the assistant service (services/assistant-service.js)
 * @param {import("express").RequestHandler} heavyLimiter  rate limit for calls that use a language model
 * @param {object} quota  the server-key allowance (services/server-quota-service.js)
 * @returns {import("express").Router}
 */
export function assistantRoutes(assistant, heavyLimiter, quota) {
  const router = Router();

  /**
   * POST /ai/ask -> 200 {answer, found, citations: [{videoId, title, heading, startSec, url}], usedNotes, provider}.
   * With no notes in context: 200 with found false (no model call).
   * Errors: 400 bad input / insecure_transport, 409 ai_key_required, 413 too large, 422 {error, kind} key or quota
   * problem, 429 busy or server_quota_exhausted, 502 py_offline.
   */
  router.post("/ai/ask", heavyLimiter, express.json({ limit: ASK_BODY_LIMIT }), async (req, res) => {
    // Answers quote the user's private notes: never let a browser or proxy keep them.
    res.set("Cache-Control", "no-store");
    const keys = readAiKeys(req);
    res.json(await assistant.ask(req.body, keys, quota.meter(req.user.id, "assistant", keys)));
  });

  return router;
}
