/* ai.js - /api/v1/ai/keys/:provider/test : checks that an AI key works, without storing it.

   What:  POST /ai/keys/:provider/test   key in the X-AQ-AI-Key header (never in the body or URL)
          -> {provider, connected, last4, status: "ok"|"failing", error?, kind?}
   Keys are kept in the user's browser; this route only asks the worker to try one.
   How it fits: mounted in routes/index.js; the logic lives in services/ai-keys-service.js.
   Read next: services/ai-keys-service.js */
import { Router } from "express";
import { readAiKeys } from "../utils/ai-key-headers.js";

/**
 * @param {object} ai  the AI keys service (services/ai-keys-service.js)
 * @param {import("express").RequestHandler} heavyLimiter  rate limit for anything that tests a key
 * @returns {import("express").Router}
 */
export function aiRoutes(ai, heavyLimiter) {
  const router = Router();

  /** POST /ai/keys/:provider/test - 200 with status "ok" or "failing" (+ error, kind). 400 unknown provider / no key. */
  router.post("/ai/keys/:provider/test", heavyLimiter, async (req, res) => {
    // The answer describes a credential: never let anything cache it.
    res.set("Cache-Control", "no-store");
    const { apiKey } = readAiKeys(req);
    res.json(await ai.testKey(req.params.provider, apiKey));
  });

  return router;
}
