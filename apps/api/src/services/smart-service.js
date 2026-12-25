/* smart-service.js - "smart arrange": a language model suggests an order for a playlist's videos and topics to cover.

   What:  a stateless proxy to the worker (POST /api/smart, GET /api/smart/<id>). The playlist comes in the
          request (it lives in the user's browser); the worker tracks the run; nothing is stored here.
   How it fits: routes/smart.js calls start() and status().
   Rules:
     - 2 to 20 videos; the playlist title goes as `name` (a hint); an optional typed goal (at most 120
       characters, the worker's limit) goes as `goal`, else the worker infers one;
     - the provider comes from the request (default PY_SMART_PROVIDER); the key from the X-AQ-AI-Key header,
       else the worker's server key, else 409 ai_key_required;
     - worker job ids are lost when the worker restarts: a 404 becomes state "error" ("interrupted").
   Read next: services/assistant-service.js */
import { createHash } from "node:crypto";
import { HttpError, bad } from "../utils/http-errors.js";
import {
  JOB_ID_RE,
  LIMITS,
  durationSec,
  isObj,
  model as modelName,
  provider as providerId,
  text,
  videoId
} from "../utils/validate.js";
import { scrubKeys } from "../utils/ai-key-headers.js";
import { short, startFailedError } from "./job-helpers.js";
import { FREE_METER as NO_METER } from "./server-quota-service.js";

const PUBLIC_STATE = { queued: "queued", running: "running", done: "ready", error: "error" };
const MIN_VIDEOS = 2,
  MAX_VIDEOS = 20;
/** Longest learning goal the user may type; the worker puts it in every prompt. */
export const MAX_GOAL = 120;
const INTERRUPTED = "The analysis was interrupted - run it again";

/** Identifies "this title, typed goal and exactly these videos" (order does not matter). Without a typed goal
    the hash is the same as for older runs, so their stored results still match. */
const fingerprintOf = (title, ids, goal = "") =>
  createHash("sha256")
    .update(JSON.stringify(goal ? [title, [...ids].sort(), goal] : [title, [...ids].sort()]))
    .digest("hex");

/**
 * Cleans the playlist sent by the browser: {title, videos: [{videoId, title, channel?, durationSec?}]}.
 *
 * @throws {HttpError} 400 bad shape, 422 too few or too many videos
 */
function cleanPlaylist(playlist) {
  if (!isObj(playlist) || !Array.isArray(playlist.videos)) throw bad("Send {playlist: {title, videos: [...]}}.");
  const title = text(playlist.title).slice(0, LIMITS.name);
  if (!title) throw bad("The playlist needs a title.");
  const videos = playlist.videos.slice(0, MAX_VIDEOS + 1).map((v) => {
    if (!isObj(v)) throw bad("Each video must be an object.");
    const id = videoId(v.videoId);
    return {
      id,
      title: text(v.title).slice(0, LIMITS.title) || `YouTube video ${id}`,
      channel: text(v.channel).slice(0, LIMITS.channel),
      duration_sec: durationSec(v.durationSec)
    };
  });
  if (videos.length < MIN_VIDEOS || videos.length > MAX_VIDEOS) {
    throw new HttpError(
      422,
      `Smart arrange needs ${MIN_VIDEOS} to ${MAX_VIDEOS} videos in the playlist (this one has ${playlist.videos.length}).`
    );
  }
  return { title, videos };
}

/**
 * The optional learning goal the user typed: trimmed, empty when absent.
 *
 * @throws {HttpError} 400 not a string or longer than MAX_GOAL (code invalid_goal)
 */
function cleanGoal(goal) {
  if (goal == null) return "";
  if (typeof goal !== "string") throw new HttpError(400, "goal must be text.", { code: "invalid_goal" });
  const trimmed = goal.trim();
  if (trimmed.length > MAX_GOAL)
    throw new HttpError(400, `Keep the goal under ${MAX_GOAL} characters.`, { code: "invalid_goal" });
  return trimmed;
}

/**
 * Builds the smart playlist service.
 *
 * @param {object} deps
 * @param {object} deps.py      the worker client (services/worker-client.js)
 * @param {object} deps.ai      the AI keys service: requireKey() and defaults
 * @param {object} deps.config  uses config.notes.pyTimeoutMs, config.pySmartProvider and config.pySmartModel
 * @param {Function | null} [deps.onChange]  onChange(kind, ids, before, after) for the dev tracker
 * @returns {{ start: Function, status: Function }}
 */
export function createSmartService({ py, ai, config, onChange = null }) {
  const timeout = config.notes.pyTimeoutMs;

  /** Public state: {state, pct, stage, message, error, jobId, fingerprint, current, generatedAt, provider, model, result?, usage?}. */
  function toPublic(job, extra) {
    const state = PUBLIC_STATE[job.status] || "queued";
    const pct = Number(job.pct);
    const out = {
      state,
      pct: state === "ready" ? 100 : Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0,
      stage: short(job.stage, 20),
      message: state === "error" ? short(job.error || "Error", 160) : short(job.message, 160),
      error: state === "error" ? short(job.error || "The analysis engine reported an error.") : "",
      jobId: job.job_id,
      fingerprint: "",
      current: true,
      generatedAt: null,
      provider: short(job.provider, 40),
      model: short(job.model, 80),
      ...extra
    };
    // The worker reports the goal it used (typed or inferred from the videos); pass it on unchanged. The result
    // itself (goal_source, playlist_name, stats, ...) is passed through as the worker sent it.
    if (typeof job.goal === "string") out.goal = job.goal;
    if (state === "ready") {
      if (!isObj(job.result)) return { ...out, state: "error", error: "The analysis finished without a result." };
      out.result = job.result;
      out.usage = isObj(job.usage) ? job.usage : {};
    }
    return out;
  }

  /**
   * POST /smart - starts a run for the playlist in the body.
   *
   * @param {unknown} body  {playlist: {title, videos}, goal?, provider?, model?}
   * @param {{apiKey: string|null}} keys  from the request headers
   * @returns {Promise<object>} the status of the new run (state "queued")
   * @param {{reserve: Function, refund: Function}} [meter]  the server-key allowance (services/server-quota-service.js)
   * @throws {HttpError} 400 bad input, 409 ai_key_required, 422 video count or worker refusal,
   *         429 busy or server_quota_exhausted, 503 py_offline
   */
  async function start(body, keys, meter = NO_METER) {
    if (!isObj(body)) throw bad("Send a JSON object {playlist, provider?, model?}.");
    const playlist = cleanPlaylist(body.playlist);
    const goal = cleanGoal(body.goal);
    const provider = providerId(body.provider, config.pySmartProvider);
    // PY_SMART_MODEL names a model of PY_SMART_PROVIDER; another provider uses the worker's default model.
    const model = modelName(body.model) || (provider === config.pySmartProvider ? config.pySmartModel : "");
    await ai.requireKey(provider, keys.apiKey, "smart");

    // The title is only a hint; the worker infers the goal unless the user typed one.
    const payload = { name: playlist.title, videos: playlist.videos, provider };
    if (goal) payload.goal = goal;
    if (model) payload.model = model;
    if (keys.apiKey) payload.api_key = keys.apiKey;
    // Only a run the worker really starts (202) spends the user's server-key allowance.
    meter.reserve();
    let answer;
    try {
      answer = await py.json("/api/smart", { method: "POST", timeout, body: payload });
    } catch (e) {
      meter.refund();
      throw e;
    }
    const started = answer.status === 202 && isObj(answer.json) && JOB_ID_RE.test(String(answer.json.job_id || ""));
    if (!started) meter.refund();
    if (answer.status === 429)
      throw new HttpError(429, "The analysis service is busy. Try again in a few seconds.", { retryAfter: 6 });
    if (!started) {
      const refused = startFailedError(answer, `The analysis service answered with status ${answer.status}.`);
      refused.message = short(scrubKeys(refused.message, keys));
      throw refused;
    }
    const job = {
      job_id: answer.json.job_id,
      status: "queued",
      pct: 0,
      stage: "",
      message: "Queued...",
      provider,
      model
    };
    if (onChange) onChange("smart", {}, null, { job_id: job.job_id, status: "queued", stage: "", pct: 0 });
    return toPublic(job, {
      fingerprint: fingerprintOf(
        playlist.title,
        playlist.videos.map((v) => v.id),
        goal
      ),
      generatedAt: new Date().toISOString()
    });
  }

  /**
   * GET /smart/:jobId - the run's state from the worker. A job the worker no longer knows is an error.
   *
   * @param {string} jobId  32 hex characters (checked here)
   * @throws {HttpError} 400 bad id, 503 py_offline, 502 an unusable worker answer
   */
  async function status(jobId) {
    if (!JOB_ID_RE.test(String(jobId))) throw bad("Invalid job id.");
    const answer = await py.json(`/api/smart/${jobId}`, { timeout });
    if (answer.status === 404) return toPublic({ job_id: jobId, status: "error", error: INTERRUPTED }, {});
    if (answer.status !== 200 || !isObj(answer.json))
      throw new HttpError(502, `The analysis service answered with status ${answer.status}.`);
    return toPublic({ ...answer.json, job_id: jobId }, {});
  }

  return { start, status };
}
