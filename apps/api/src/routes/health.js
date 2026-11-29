/* health.js - GET /api/v1/health  (no login needed)

   What:  reports whether the database works and which release is running (`version`, `commit`).
          With ?deep=1 it also asks the Python worker and adds `notesService`, `localModel` (is the
          local LLM up, as the worker reports it), `dbBusy` (the SQLite write-contention counter, see
          db/database.js), `worker` ({version, commit} from the worker's own health), `notesFormat`
          (the worker's notes format version) and `status` ("ok", or "degraded" when the API and the
          worker run different commits; a mismatch never fails the check).
   How it fits: mounted in routes/index.js before the authentication middleware.
   Read next: routes/me.js */
import { Router } from "express";
import { dbBusy } from "../db/database.js";

/* The worker's /api/providers lists {id: "local", online: bool, ...}; "ok" only when the worker says its local
   model server answers. The API never calls the model server itself: the worker is its only client. */
function localModelState(json) {
  const list = json && Array.isArray(json.providers) ? json.providers : [];
  const p = list.find((x) => x && x.id === "local");
  if (!p) return "offline";
  return p.online === true || p.available === true || p.ok === true || p.status === "ok" ? "ok" : "offline";
}

/* Reads {version, commit, notes format} from the worker's /api/health answer. Older workers have no
   such route, so every field may be missing and is then reported as null. */
function workerIdentity(json) {
  const j = json && typeof json === "object" ? json : {};
  const str = (v) => (typeof v === "string" && v ? v : null);
  return {
    version: str(j.version),
    commit: str(j.commit),
    notesFormat: str(j.notesFormat ?? j.notes_format ?? j.format_version)
  };
}

/**
 * @param {object} deps
 * @param {import("node:sqlite").DatabaseSync} deps.db
 * @param {object} deps.py  the worker client
 * @param {string} deps.version  the app version, reported as `version`
 * @param {string} [deps.commit]  the short git commit, reported as `commit`
 * @returns {import("express").Router}
 */
export function healthRoutes({ db, py, version, commit = "unknown" }) {
  const router = Router();

  /** GET /health[?deep=1] - 200 {ok: true, ...} when the database answers, 503 when it does not. */
  router.get("/health", async (req, res) => {
    let dbOk = true;
    try {
      db.prepare("SELECT 1").get();
    } catch {
      dbOk = false;
    }
    const out = {
      ok: dbOk,
      service: "aq-api",
      version,
      commit,
      notesFormat: null,
      uptimeSec: Math.round(process.uptime()),
      db: dbOk ? "ok" : "error"
    };

    if (req.query.deep === "1") {
      out.dbBusy = dbBusy(db);
      out.localModel = "offline";
      // /api/providers is cheap and proves the worker answers.
      try {
        const answer = await py.json("/api/providers", { timeout: 2000 });
        out.notesService = answer.status === 200 ? "ok" : "error";
        if (answer.status === 200) out.localModel = localModelState(answer.json);
      } catch {
        out.notesService = "offline";
      }
      out.worker = { version: null, commit: null };
      if (out.notesService === "ok") {
        try {
          const answer = await py.json("/api/health", { timeout: 2000 });
          if (answer.status === 200) {
            const w = workerIdentity(answer.json);
            out.worker = { version: w.version, commit: w.commit };
            out.notesFormat = w.notesFormat;
          }
        } catch {
          // identity stays null; the worker itself answered /api/providers above
        }
      }
      const mismatch = out.worker.commit !== null && out.worker.commit !== commit;
      out.status = mismatch ? "degraded" : "ok";
    }
    res.status(dbOk ? 200 : 503).json(out);
  });

  return router;
}
