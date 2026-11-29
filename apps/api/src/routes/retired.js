/* retired.js - routes whose data now lives in the user's browser answer 410 Gone {code: "moved_to_browser"}.

   What:  playlists, watch progress, the notes list, the browser import, saved AI keys and task choices, and the
          per-playlist smart routes. A browser tab opened before the release still calls them; the 410 lets it
          show "reload the page" instead of failing in a confusing way. These answers stay for one release.
   How it fits: mounted in routes/index.js after authentication and before the live routes, so a retired path
          never reaches a live router (e.g. POST /ai/keys/:provider/test stays live, PUT /ai/keys/:provider does not).
   Read next: routes/migration.js */
import { Router } from "express";
import { HttpError } from "../utils/http-errors.js";

const gone = (_req, _res, next) =>
  next(new HttpError(410, "This data now lives in your browser. Reload the page.", { code: "moved_to_browser" }));

/** @returns {import("express").Router} */
export function retiredRoutes() {
  const router = Router();
  router.get("/notes", gone);
  router.all("/playlists{/*rest}", gone); // also /playlists/:id/smart and every video route
  router.all("/progress{/*rest}", gone);
  router.post("/sync/import", gone);
  router.get("/ai", gone);
  router.put("/ai/keys/:provider", gone);
  router.delete("/ai/keys/:provider", gone);
  router.put("/ai/tasks/:task", gone);
  return router;
}
