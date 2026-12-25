/* notes.js - /api/v1/notes : lecture notes per video and language, from the shared notes cache.

   What:  GET  /notes/:videoId?lang=        status {videoId, language, cacheKey, state, pct, stage, message, error, jobId, pages}
          GET  /notes/:videoId/file?lang=   the cached gzip envelope (404 not_cached, 503 cache_unavailable)
          POST /notes/:videoId {language?, provider?, model?} + key headers
                                            hit: 200 gzip; a job for these notes runs or was started: 202 status
          GET  /notes/:videoId/draft|html|pdf?lang=   streamed from the worker
          POST /notes/render/pdf            a PDF from a gzip envelope in the body (max 5 MB), nothing stored
   Hand-off: the gzip file is the stored bytes, sent as Content-Type application/gzip with NO Content-Encoding.
          With Content-Encoding the browser (and Cloudflare) would decompress on the fly and the bytes would no
          longer be what was stored; the browser decompresses with DecompressionStream itself.
   How it fits: mounted in routes/index.js; the logic lives in services/notes-service.js.
   Read next: routes/smart.js */
import express, { Router } from "express";
import { bad } from "../utils/http-errors.js";
import { isObj, language, model, provider, videoId } from "../utils/validate.js";
import { readAiKeys } from "../utils/ai-key-headers.js";
import { pipeFile } from "../utils/pipe-file.js";

/** Largest notes envelope accepted for rendering: a gzip notes file is roughly 15-70 KB. */
const RENDER_BODY_LIMIT = "5mb";

/**
 * Sends a cached notes file: the gzip hand-off headers, then the worker's bytes untouched.
 * The file under a cache key never changes, so the browser may keep it for a year.
 */
async function sendCached(req, res, { key, upstream }) {
  // The worker sends Cache-Control: no-store on its hop; the browser-facing answer is cacheable on purpose.
  // ETag and the notes headers come from the worker when it sends them, else from the key lookup.
  const etag = upstream.headers.get("etag") || `"${key.cacheKey}"`;
  res.set({
    "Content-Type": "application/gzip",
    "Cache-Control": "private, max-age=31536000, immutable",
    ETag: etag,
    "X-AQ-Notes-Key": upstream.headers.get("x-aq-notes-key") || key.cacheKey,
    "X-AQ-Notes-Format": upstream.headers.get("x-aq-notes-format") || key.formatVersion
  });
  if (req.headers["if-none-match"] === etag) {
    await upstream.body?.cancel();
    return res.status(304).end();
  }
  await pipeFile(res, upstream, ["content-length"]);
}

/**
 * @param {object} notes  the notes service (services/notes-service.js)
 * @param {import("express").RequestHandler} heavyLimiter  rate limit for starting jobs and rendering
 * @param {object} quota  the server-key allowance (services/server-quota-service.js)
 * @returns {import("express").Router}
 */
export function notesRoutes(notes, heavyLimiter, quota) {
  const router = Router();
  const lang = (req) => language(req.query.lang);

  /**
   * POST /notes/render/pdf - body: the gzip envelope (Content-Type application/gzip, max 5 MB) -> the PDF.
   * Errors: 400 not a gzip envelope, 413 too large, 502 the worker failed.
   */
  router.post(
    "/notes/render/pdf",
    heavyLimiter,
    express.raw({ type: "application/gzip", limit: RENDER_BODY_LIMIT }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad("Send the notes as an application/gzip body.");
      const upstream = await notes.renderPdf(req.body);
      res.set("Cache-Control", "no-store");
      await pipeFile(res, upstream, ["content-type", "content-disposition", "content-length"]);
    }
  );

  /** GET /notes/:videoId?lang= - the notes status for one video ("ready" = in the shared cache). */
  router.get("/notes/:videoId", async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await notes.status(videoId(req.params.videoId), lang(req)));
  });

  /** GET /notes/:videoId/file?lang= - the cached gzip envelope. 404 not_cached, 503 cache_unavailable. */
  router.get("/notes/:videoId/file", async (req, res) => {
    await sendCached(req, res, await notes.cachedFile(videoId(req.params.videoId), lang(req)));
  });

  /**
   * POST /notes/:videoId {language?, provider?, model?}; the AI key travels in X-AQ-AI-Key (and X-AQ-Groq-Key).
   * 200 = the cached gzip file (no key needed), 202 = status JSON of the job for these notes.
   * Without the user's own key, a newly started job spends one token of the server-key allowance.
   * Errors: 400 bad input / insecure_transport, 409 ai_key_required, 429 worker busy or server_quota_exhausted,
   *         503 py_offline,
   *         422/502 the worker refused.
   */
  router.post("/notes/:videoId", heavyLimiter, async (req, res) => {
    const id = videoId(req.params.videoId);
    const body = req.body === undefined ? {} : req.body;
    if (!isObj(body)) throw bad("Send a JSON object {language?, provider?, model?}.");
    const keys = readAiKeys(req);
    const options = {
      language: language(body.language ?? req.query.lang),
      provider: provider(body.provider, ""),
      model: model(body.model)
    };
    const out = await notes.start(id, options, keys, quota.meter(req.user.id, "notes", keys));
    if (out.hit) return sendCached(req, res, out.hit);
    res.set("Cache-Control", "no-store");
    res.status(202).json(out.status);
  });

  /** GET /notes/:videoId/html?lang= - the notes page rendered from the cached file (404 not_cached). */
  router.get("/notes/:videoId/html", async (req, res) => {
    const upstream = await notes.renderedFile(videoId(req.params.videoId), lang(req), "html");
    // The worker's own CSP allows exactly the inline scripts in the generated page (by hash) - pass it through.
    await pipeFile(res, upstream, ["content-type", "content-security-policy", "content-length"]);
  });

  /** GET /notes/:videoId/draft?lang= - live preview of the pages finished so far while a job runs (404 until then). */
  router.get("/notes/:videoId/draft", async (req, res) => {
    const upstream = await notes.draft(videoId(req.params.videoId), lang(req));
    res.set("Cache-Control", "no-store");
    await pipeFile(res, upstream, ["content-type", "content-security-policy", "content-length"]);
  });

  /** GET /notes/:videoId/pdf?lang= - the notes PDF rendered from the cached file (404 not_cached). */
  router.get("/notes/:videoId/pdf", async (req, res) => {
    const upstream = await notes.renderedFile(videoId(req.params.videoId), lang(req), "pdf");
    await pipeFile(res, upstream, ["content-type", "content-disposition", "content-length"]);
  });

  return router;
}
