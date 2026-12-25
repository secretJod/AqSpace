/* smart.js - /api/v1/smart : "smart arrange" runs (a language model orders a playlist's videos).

   What:  POST /smart {playlist: {title, videos: [{videoId, title, durationSec?}]}, goal?, provider?, model?} + X-AQ-AI-Key
          GET  /smart/:jobId
   The playlist lives in the user's browser, so it comes with the request; nothing is stored here.
   How it fits: mounted in routes/index.js; the logic lives in services/smart-service.js.
   Read next: routes/youtube-import.js */
import { Router } from "express";
import { readAiKeys } from "../utils/ai-key-headers.js";

/**
 * @param {object} smart  the smart service (services/smart-service.js)
 * @param {import("express").RequestHandler} heavyLimiter  rate limit for starting runs
 * @param {object} quota  the server-key allowance (services/server-quota-service.js)
 * @returns {import("express").Router}
 */
export function smartRoutes(smart, heavyLimiter, quota) {
  const router = Router();
  router.use("/smart", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  /**
   * POST /smart - starts a run: 202 with its status (jobId to poll).
   * Errors: 400 bad input / invalid_goal / insecure_transport, 409 ai_key_required, 422 too few or too many videos,
   *         429 worker busy or server_quota_exhausted (no own key and the daily allowance is used), 503 py_offline.
   */
  router.post("/smart", heavyLimiter, async (req, res) => {
    const keys = readAiKeys(req);
    res.status(202).json(await smart.start(req.body, keys, quota.meter(req.user.id, "smart", keys)));
  });

  /** GET /smart/:jobId - the run's state; "ready" includes the result. */
  router.get("/smart/:jobId", async (req, res) => {
    res.json(await smart.status(req.params.jobId));
  });

  return router;
}
