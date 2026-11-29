/* migration.js - /api/v1/migration : the one-time move of a user's server data into their browser.

   What:  GET  /migration/export     the user's data as a gzip JSON body (Content-Type application/gzip, no
                                     Content-Encoding, Cache-Control no-store). It holds the user's AI keys.
          POST /migration/complete {counts: {playlists, progress, notes, aiKeys}}
                                     200 {ok: true} after deleting the user's rows; 409 migration_mismatch otherwise
   Safety: the export is only sent over HTTPS or straight from this machine (insecure_transport otherwise),
          is never logged and never cached.
   How it fits: mounted in routes/index.js; the logic lives in services/migration-service.js.
   Read next: services/migration-service.js */
import { Router } from "express";
import { gzipSync } from "node:zlib";
import { requireSecureTransport } from "../utils/ai-key-headers.js";

/**
 * @param {object} migration  the migration service (services/migration-service.js)
 * @param {import("express").RequestHandler} heavyLimiter  rate limit (the export reads every notes file)
 * @returns {import("express").Router}
 */
export function migrationRoutes(migration, heavyLimiter) {
  const router = Router();
  router.use("/migration", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  /** GET /migration/export - gzip JSON {version, userId, playlists, progress, notes, smartRuns, taskProviders, aiKeys}. */
  router.get("/migration/export", heavyLimiter, async (req, res) => {
    requireSecureTransport(req);
    const body = gzipSync(Buffer.from(JSON.stringify(await migration.exportData(req.user)), "utf8"));
    res.set({ "Content-Type": "application/gzip", "Content-Length": String(body.length) });
    res.end(body);
  });

  /** POST /migration/complete {counts} - 200 {ok: true}; 409 {code: "migration_mismatch", expected} deletes nothing. */
  router.post("/migration/complete", heavyLimiter, async (req, res) => {
    res.json(await migration.complete(req.user, req.body));
  });

  return router;
}
