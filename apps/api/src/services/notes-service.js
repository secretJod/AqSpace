/* notes-service.js - lecture notes for a video: look them up in the shared cache, start them, follow progress.

   What:  a stateless proxy to the worker. The worker owns the content-addressed notes cache and is the only
          job tracker; this service keeps nothing per user and has no table.
            - the cache key is computed only by the worker (GET /api/cache/key); this service never hashes;
            - a cached file is streamed to the browser byte for byte (gzip, no Content-Encoding);
            - a job is found by its cache key (GET /api/jobs?cache_key=), so it survives an API restart and two
              users asking for the same video share one job.
   How it fits: routes/notes.js calls status() / start() / cachedFile() / renderedFile() / draft() / renderPdf().
   Rules:
     - a cache hit never needs an AI key and never calls a model;
     - a miss needs the user's key (X-AQ-AI-Key) or a worker server key for the provider, else 409 ai_key_required;
     - keys go to the worker only in the JSON body of POST /api/jobs and are never kept here;
     - a worker restart loses running jobs: status() then says "none" and the browser posts again with its key
       (the worker resumes from its per-video chunk checkpoints).
   States: none / queued / running / ready (in the shared cache) / error.
   Read next: routes/notes.js */
import { HttpError } from "../utils/http-errors.js";
import { CACHE_KEY_RE, JOB_ID_RE, isObj } from "../utils/validate.js";
import { scrubKeys } from "../utils/ai-key-headers.js";
import { short, startFailedError } from "./job-helpers.js";
import { FREE_METER as NO_METER } from "./server-quota-service.js";

const JOB_STATE = { queued: "queued", running: "running", done: "ready", error: "error" };
/** Rendering a PDF from a body can take a while for long notes. */
const RENDER_TIMEOUT_MS = 120_000;

/**
 * Builds the notes service.
 *
 * @param {object} deps
 * @param {object} deps.py      the worker client (services/worker-client.js)
 * @param {object} deps.ai      the AI keys service: requireKey(provider, apiKey, task) and defaults
 * @param {object} deps.config  uses config.notes.pyTimeoutMs
 * @param {Function | null} [deps.onChange]  onChange(kind, ids, before, after) when a job changes state
 *        (the dev tracker records these as job events)
 * @returns {{ status: Function, start: Function, cachedFile: Function, renderedFile: Function, draft: Function,
 *            renderPdf: Function }}
 */
export function createNotesService({ py, ai, config, onChange = null }) {
  const timeout = config.notes.pyTimeoutMs;
  const lastSeen = new Map(); // cacheKey -> last job snapshot, only to report state changes to onChange

  // -------------------------------------------------------------------------
  // 1. Asking the worker
  // -------------------------------------------------------------------------

  /** Worker answers that mean "the shared cache cannot be reached right now". */
  const cacheDown = () => new HttpError(503, "Shared notes are unavailable right now.", { code: "cache_unavailable" });

  /** {cacheKey, formatVersion, language, cached} for a video and language. */
  async function lookup(videoId, language) {
    const q = new URLSearchParams({ video_id: videoId, language });
    const answer = await py.json(`/api/cache/key?${q}`, { timeout });
    const data = isObj(answer.json) ? answer.json : {};
    if (answer.status === 400) {
      const code = data.code === "invalid_language" ? "invalid_language" : "invalid_video_id";
      throw new HttpError(400, short(data.error) || "Invalid video or language.", { code });
    }
    if (answer.status !== 200 || !CACHE_KEY_RE.test(String(data.cache_key || ""))) {
      throw new HttpError(502, `The notes service answered with status ${answer.status}.`);
    }
    return {
      cacheKey: data.cache_key,
      formatVersion: String(data.format_version ?? ""),
      language: typeof data.language === "string" ? data.language : language,
      cached: data.cached === true
    };
  }

  /** The worker's running (or just finished) job for a cache key, or null. Network trouble -> null as well. */
  async function findJob(cacheKey) {
    const answer = await py.json(`/api/jobs?cache_key=${cacheKey}`, { timeout });
    if (answer.status !== 200 || !isObj(answer.json) || !JOB_ID_RE.test(String(answer.json.job_id || ""))) return null;
    return answer.json;
  }

  /** "message (chunk i/N)" when the worker reports chunk counters that its message does not already show. */
  function progressMessage(job) {
    const msg = short(job.message, 160);
    const i = Number(job.chunk),
      n = Number(job.chunks);
    const counters = job.chunk != null && job.chunks != null && Number.isInteger(i) && Number.isInteger(n);
    if (!counters || n <= 0 || i < 0 || i > n || /\d+\s*\/\s*\d+/.test(msg)) return msg;
    const tag = `chunk ${i}/${n}`;
    return msg ? `${msg.slice(0, 160 - tag.length - 3)} (${tag})` : tag;
  }

  /** Public status JSON: {videoId, language, cacheKey, state, pct, stage, message, error, jobId, pages}. */
  function toPublic(videoId, key, job, extra = {}) {
    const base = { videoId, language: key.language, cacheKey: key.cacheKey, formatVersion: key.formatVersion };
    if (key.cached) {
      return { ...base, state: "ready", pct: 100, stage: "", message: "Notes ready", error: "", jobId: null, pages: 0 };
    }
    if (!job)
      return { ...base, state: "none", pct: 0, stage: "", message: "", error: "", jobId: null, pages: 0, ...extra };
    const state = JOB_STATE[job.status] || "queued";
    const pct = Number(job.pct);
    const pages = Number(job.pages);
    return {
      ...base,
      state,
      pct: state === "ready" ? 100 : Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0,
      stage: short(job.stage, 20),
      message: state === "error" ? short(job.error || "Error", 160) : progressMessage(job),
      error: state === "error" ? short(job.error || "The notes engine reported an error.") : "",
      jobId: job.job_id,
      pages: state === "running" && Number.isFinite(pages) ? Math.max(0, Math.min(100, Math.round(pages))) : 0,
      ...extra
    };
  }

  /** Tells the dev tracker when a job's status, stage or progress changed (no ids beyond video and job). */
  function report(videoId, key, job) {
    if (!onChange || !job) return;
    const pct = job.status === "done" ? 100 : Number(job.pct) || 0;
    const after = { job_id: job.job_id, status: job.status, stage: short(job.stage, 20), pct };
    onChange("notes", { videoId }, lastSeen.get(key.cacheKey) || null, after);
    if (job.status === "done" || job.status === "error") lastSeen.delete(key.cacheKey);
    else lastSeen.set(key.cacheKey, after);
  }

  // -------------------------------------------------------------------------
  // 2. Public functions (used by routes/notes.js)
  // -------------------------------------------------------------------------

  /**
   * The notes status for a video and language. "ready" means the notes are in the shared cache.
   *
   * @param {string} videoId  a validated YouTube id
   * @param {string} language a normalised language code
   */
  async function status(videoId, language) {
    const key = await lookup(videoId, language);
    if (key.cached) return toPublic(videoId, key, null);
    const job = await findJob(key.cacheKey);
    report(videoId, key, job);
    return toPublic(videoId, key, job);
  }

  /**
   * POST /notes/:videoId. A hit returns the cached file (no key, no model call); a running job for the same
   * notes (any user's) is returned as it is; otherwise one worker job is started.
   *
   * @param {string} videoId
   * @param {{language: string, provider?: string, model?: string}} options  validated by the route
   * @param {{apiKey: string|null, groqKey: string|null}} keys  from the request headers
   * @param {{reserve: Function, refund: Function}} [meter]  the server-key allowance (services/server-quota-service.js)
   * @returns {Promise<{hit: {key, upstream: Response}} | {status: object}>}
   * @throws {HttpError} 409 ai_key_required, 429 worker busy or server_quota_exhausted, 422 / 502 the worker
   *         refused, 503 py_offline
   */
  async function start(videoId, { language, provider, model }, keys, meter = NO_METER) {
    const key = await lookup(videoId, language);
    if (key.cached) {
      const hit = await openCached(key);
      if (hit) return { hit };
    }
    const running = await findJob(key.cacheKey);
    if (running && (running.status === "queued" || running.status === "running")) {
      return { status: toPublic(videoId, key, running, { cached: true }) };
    }

    const chosen = provider || ai.defaults.notes;
    await ai.requireKey(chosen, keys.apiKey, "notes"); // a miss needs a key (or a server key)
    const body = { url: "https://www.youtube.com/watch?v=" + videoId, provider: chosen, language: key.language };
    if (model) body.model = model;
    if (keys.apiKey) body.api_key = keys.apiKey;
    if (keys.groqKey) body.groq_key = keys.groqKey;

    // Only a job the worker really starts (202) spends the user's server-key allowance; a late cache hit,
    // a busy worker or a refusal gives the token back.
    meter.reserve();
    let answer;
    try {
      answer = await py.json("/api/jobs", { method: "POST", timeout, body });
    } catch (e) {
      meter.refund();
      throw e;
    }
    const data = isObj(answer.json) ? answer.json : {};
    const started = answer.status === 202 && JOB_ID_RE.test(String(data.job_id || ""));
    if (!started) meter.refund();
    if (answer.status === 200 && data.cached === true) {
      // Someone else's notes reached the cache between our lookup and the start.
      const hit = await openCached({ ...key, cached: true });
      if (hit) return { hit };
    }
    if (answer.status === 429)
      throw new HttpError(429, "The notes service is busy. Try again in a few seconds.", { retryAfter: 6 });
    if (!started) {
      const refused = startFailedError(answer, `The notes service answered with status ${answer.status}.`);
      refused.message = short(scrubKeys(refused.message, keys));
      throw refused;
    }
    const job = { job_id: data.job_id, status: "queued", pct: 0, stage: "", message: "Queued..." };
    report(videoId, key, job);
    return { status: toPublic(videoId, key, job) };
  }

  /** Opens the cached file of a key as a stream. null when it went missing; 503 when the cache is down. */
  async function openCached(key) {
    const upstream = await py.raw(`/api/cache/${key.cacheKey}`, { timeout });
    if (upstream.status === 200) {
      if (upstream.headers.get("content-encoding")) {
        // fetch would already have decompressed it, so the bytes are no longer the stored file.
        await upstream.body?.cancel();
        throw new HttpError(502, "The notes service sent the notes in an unexpected encoding.");
      }
      return { key, upstream };
    }
    await upstream.body?.cancel();
    if (upstream.status === 404) return null;
    throw cacheDown();
  }

  /**
   * GET /notes/:videoId/file - the cached gzip envelope as a stream.
   *
   * @returns {Promise<{key, upstream: Response}>}
   * @throws {HttpError} 404 not_cached, 503 cache_unavailable
   */
  async function cachedFile(videoId, language) {
    const key = await lookup(videoId, language);
    const hit = key.cached ? await openCached(key) : null;
    if (!hit) throw new HttpError(404, "These notes are not in the shared cache.", { code: "not_cached" });
    return hit;
  }

  /**
   * GET /notes/:videoId/html|pdf - rendered by the worker from the cached file.
   *
   * @param {"html" | "pdf"} kind
   * @returns {Promise<Response>} the worker response to stream through
   * @throws {HttpError} 404 not_cached, 503 cache_unavailable, 502 any other worker failure
   */
  async function renderedFile(videoId, language, kind) {
    const key = await lookup(videoId, language);
    if (!key.cached) throw new HttpError(404, "These notes are not in the shared cache.", { code: "not_cached" });
    const res = await py.raw(`/api/cache/${key.cacheKey}/notes.${kind}`, { timeout: RENDER_TIMEOUT_MS });
    if (res.ok) return res;
    await res.body?.cancel();
    if (res.status === 404)
      throw new HttpError(404, "These notes are not in the shared cache.", { code: "not_cached" });
    if (res.status === 503) throw cacheDown();
    throw new HttpError(502, "The notes service could not provide the file.");
  }

  /**
   * GET /notes/:videoId/draft - the live preview of the pages finished so far while a job for these notes runs.
   *
   * @returns {Promise<Response>}
   * @throws {HttpError} 404 when no job runs or no page is ready yet
   */
  async function draft(videoId, language) {
    const key = await lookup(videoId, language);
    const job = key.cached ? null : await findJob(key.cacheKey);
    if (!job || job.status !== "running" || !Number(job.pages)) throw new HttpError(404, "No pages are ready yet.");
    const res = await py.raw(`/api/jobs/${job.job_id}/draft.html`);
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpError(404, "No pages are ready yet.");
    }
    return res;
  }

  /**
   * POST /notes/render/pdf - a PDF from a gzip envelope the browser holds (migrated or private notes).
   * Nothing is stored.
   *
   * @param {Buffer} gzipBody
   * @returns {Promise<Response>}
   * @throws {HttpError} 400 when the worker refuses the envelope, 502 any other worker failure
   */
  async function renderPdf(gzipBody) {
    const res = await py.raw("/api/render/pdf", {
      method: "POST",
      timeout: RENDER_TIMEOUT_MS,
      body: gzipBody,
      contentType: "application/gzip"
    });
    if (res.ok) return res;
    let message = "";
    try {
      const data = await res.json();
      message = short(data && data.error);
    } catch {
      /* not JSON */
    }
    if (res.status === 413) throw new HttpError(413, "The notes are too large to render.");
    if (res.status >= 400 && res.status < 500) throw new HttpError(400, message || "These notes could not be read.");
    throw new HttpError(502, "The notes service could not render the PDF.");
  }

  return { status, start, cachedFile, renderedFile, draft, renderPdf };
}
