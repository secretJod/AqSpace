/* quota.js - GET /api/v1/ai/quota : how much AI work the signed-in user has left on the server's own key.

   What:  {tasks: {notes|smart|assistant: {capacity, unlimited, remaining, nextTokenInSec, fullInSec}}, periodSec}
          The server cannot know whether the browser holds the user's own key (keys stay in the browser), so this
          only reports the server-key buckets; work done with the user's own key never uses them.
   How it fits: mounted in routes/index.js after authentication; the logic lives in services/server-quota-service.js.
   Read next: services/server-quota-service.js */
import { Router } from "express";

/**
 * @param {object} quota  the server-key allowance (services/server-quota-service.js)
 * @returns {import("express").Router}
 */
export function quotaRoutes(quota) {
  const router = Router();

  /** GET /ai/quota - the signed-in user's server-key buckets. Read only: asking spends nothing. */
  router.get("/ai/quota", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(quota.snapshot(req.user.id));
  });

  return router;
}
