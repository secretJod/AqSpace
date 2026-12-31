/* routes/index.js - builds the /api/v1 router from the per-area routers.

   What:  one place that shows every API area and the ORDER the middleware runs in.
   How it fits: app.js mounts the result at "/api/v1".
   Order matters:
     1. general rate limit
     2. /health                 (no login)
        /metrics/web            (no login: anonymous speed numbers; /metrics/summary is local dev only)
        /auth/google/*, /auth/logout (AUTH_MODE=google), /auth/status   (no login)
     3. authenticate            (sets req.user; 401 code "auth_required" when signed out)
     4. /me
        retired routes          (410 moved_to_browser: playlists, progress, the notes list, saved keys)
        /ai/quota               (the user's server-key allowance)
        /ai/ask                 (its own 2 MB JSON parser, so it comes before the shared one)
     5. express.json()          (shared body parser, config.bodyLimit)
     6. notes, smart, AI key test, migration, YouTube import
     7. anything else -> 404
   Read next: routes/notes.js */
import express from "express";
import { notFoundHandler } from "../middleware/error-handler.js";
import { healthRoutes } from "./health.js";
import { meRoutes } from "./me.js";
import { authStatusRoutes } from "./auth-status.js";
import { retiredRoutes } from "./retired.js";
import { notesRoutes } from "./notes.js";
import { smartRoutes } from "./smart.js";
import { aiRoutes } from "./ai.js";
import { assistantRoutes } from "./assistant.js";
import { migrationRoutes } from "./migration.js";
import { youtubeImportRoutes } from "./youtube-import.js";
import { quotaRoutes } from "./quota.js";
import { metricsRoutes } from "./metrics.js";
import { rateLimit } from "../middleware/rate-limit.js";

/**
 * Builds the /api/v1 router.
 *
 * @param {object} deps  everything app.js built: db, repo, py (worker client), the notes, smart, ai, assistant and
 *        migration services, quota, metrics, config, authenticate (middleware), google (null in AUTH_MODE=local), localUserId,
 *        the two rate limiters, version
 * @returns {import("express").Router}
 */
export function createApiRouter({
  db,
  repo,
  py,
  notes,
  smart,
  ai,
  assistant,
  migration,
  quota,
  metrics,
  config,
  authenticate,
  google,
  localUserId,
  generalLimiter,
  heavyLimiter,
  version
}) {
  const api = express.Router();

  api.use(generalLimiter);
  api.use(healthRoutes({ db, py, version, commit: config.commit }));
  api.use(
    metricsRoutes({
      metrics,
      py,
      limiter: rateLimit({ max: 60, windowMs: 60_000, trustCf: config.trustCfHeaders }),
      devTools: config.devTools
    })
  );
  if (google) api.use(google.routes); // login / callback / logout need no user
  api.use(
    authStatusRoutes(
      repo,
      config.authMode,
      google ? google.currentUser : () => localUserId,
      migration.pending,
      config.authMode === "google" ? config.google.clientId : null,
      google
        ? {
            waitlisted: google.waitlisted,
            open: () => !config.google.maxUsers || repo.countExternalUsers() < config.google.maxUsers
          }
        : undefined
    )
  );
  api.use(authenticate);
  api.use(meRoutes(repo));
  api.use(retiredRoutes());
  api.use(quotaRoutes(quota));
  api.use(assistantRoutes(assistant, heavyLimiter, quota));
  api.use(express.json({ limit: config.bodyLimit }));
  api.use(notesRoutes(notes, heavyLimiter, quota));
  api.use(smartRoutes(smart, heavyLimiter, quota));
  api.use(aiRoutes(ai, heavyLimiter));
  api.use(migrationRoutes(migration, heavyLimiter));
  api.use(youtubeImportRoutes(py, config, heavyLimiter));
  api.use(notFoundHandler);

  return api;
}
