/* assistant-service.js - answers a question from the notes the user's browser sends with it.

   What:  ask(body, keys) checks the question and the notes in `context` (the browser picks which of its notes to
          search), checks there is a usable key for the provider, and asks the worker (POST /api/ask) with the notes
          inline. The worker ranks passages, asks the model and answers with citations; this service turns them
          into in-app links.
   Citations: only kept for videos that were sent, so the worker or the model cannot point at anything else.
   Privacy: the question, the notes and the key are never logged or stored; the key travels to the worker only in
          the request body.
   How it fits: created in app.js; routes/assistant.js calls ask().
   Read next: services/ai-keys-service.js */
import { HttpError, bad } from "../utils/http-errors.js";
import { LIMITS, isObj, model as modelName, provider as providerId, text, videoId } from "../utils/validate.js";
import { scrubKeys } from "../utils/ai-key-headers.js";
import { short } from "./job-helpers.js";
import { FREE_METER as NO_METER } from "./server-quota-service.js";

/** Longest question accepted, in characters (after trimming). */
export const MAX_QUESTION = 500;
/** Most notes sent with one question: the worker accepts at most 20 inline notes, so the same limit applies here. */
export const MAX_NOTES = 20;
/** A model answer over many notes can take a while; this is far longer than the usual worker timeout. */
const ASK_TIMEOUT_MS = 90_000;
const MAX_ANSWER_CHARS = 20_000;
const MAX_CITATIONS = 20;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/; // a browser playlist id (a UUID, or "s<n>" for migrated ones)
const NO_NOTES_ANSWER = "You don't have any finished notes yet. Make notes for a lecture first, then ask again.";
const ERROR_KINDS = ["invalid", "quota", "network", "other"];

/**
 * In-app link to a video's notes at a moment: the split view route plus `?t=<seconds>`.
 *
 * @param {string|null} playlistId  the browser playlist that holds the video (null = none)
 * @param {string} videoId
 * @param {number} startSec
 * @returns {string|null}
 */
export function citationUrl(playlistId, videoId, startSec) {
  if (!playlistId) return null;
  return `#/playlist/${playlistId}/notes/${videoId}?t=${startSec}`;
}

/** The notes the browser sent: [{videoId, title, notes, playlistId?}], at most MAX_NOTES, or a 400. */
function cleanContext(context) {
  if (context == null) return [];
  if (!Array.isArray(context)) throw bad("context must be a list of notes.");
  if (context.length > MAX_NOTES)
    throw new HttpError(400, `Send at most ${MAX_NOTES} notes with one question.`, { code: "too_many_notes" });
  return context.map((c) => {
    if (!isObj(c) || !isObj(c.notes)) throw bad("Each context entry needs {videoId, title, notes}.");
    const playlistId = typeof c.playlistId === "string" && PLAYLIST_ID_RE.test(c.playlistId) ? c.playlistId : null;
    return { videoId: videoId(c.videoId), title: text(c.title).slice(0, LIMITS.title), notes: c.notes, playlistId };
  });
}

/**
 * Builds the assistant service.
 *
 * @param {object} deps
 * @param {object} deps.py  the worker client (services/worker-client.js)
 * @param {object} deps.ai  the AI keys service: requireKey() and defaults
 * @returns {{ ask: Function }}
 */
export function createAssistantService({ py, ai }) {
  /**
   * Answers a question from the notes in the request.
   *
   * @param {unknown} body  {question, provider?, model?, context: [{videoId, title, notes, playlistId?}]}
   * @param {{apiKey: string|null}} keys  from the request headers
   * @returns {Promise<{answer: string, found: boolean, citations: object[], usedNotes: number, provider: string}>}
   * @throws {HttpError} 400 bad input, 409 ai_key_required, 422 {kind} key or quota problem, 429 worker busy,
   *         502 py_offline or an unusable worker answer
   */
  async function ask(body, keys, meter = NO_METER) {
    if (!isObj(body)) throw bad("Send a JSON object with a question.");
    const question = text(body.question);
    if (!question) throw bad("Type a question first.");
    if (question.length > MAX_QUESTION) throw bad(`Keep the question under ${MAX_QUESTION} characters.`);
    const provider = providerId(body.provider, ai.defaults.assistant);
    const model = modelName(body.model);
    const context = cleanContext(body.context);
    // No notes: nothing for a model to read, so answer here and spend none of the user's quota.
    if (!context.length) return { answer: NO_NOTES_ANSWER, found: false, citations: [], usedNotes: 0, provider: "" };

    await ai.requireKey(provider, keys.apiKey, "assistant");
    const payload = {
      question,
      provider,
      notes: context.map((c) => ({ video_id: c.videoId, title: c.title, notes: c.notes }))
    };
    if (model) payload.model = model;
    if (keys.apiKey) payload.api_key = keys.apiKey;

    // Each answered question spends one token of the server-key allowance; any failure gives it back.
    meter.reserve();
    try {
      let answer;
      try {
        answer = await py.json("/api/ask", { method: "POST", timeout: ASK_TIMEOUT_MS, body: payload });
      } catch (e) {
        // The contract for this route reports an unreachable worker as 502 (a bad gateway, not our outage).
        if (e && e.code === "py_offline") throw new HttpError(502, e.message, { code: "py_offline" });
        throw e;
      }
      return toPublic(answer, context, provider, keys);
    } catch (e) {
      meter.refund();
      throw e;
    }
  }

  /** Maps the worker's reply (snake_case) to the public shape, or throws the matching HttpError. */
  function toPublic(answer, context, provider, keys) {
    const data = isObj(answer.json) ? answer.json : {};
    if (answer.status === 429)
      throw new HttpError(429, "The AI service is busy. Try again in a few seconds.", { retryAfter: 6 });
    if (answer.status >= 400 && answer.status < 500 && typeof data.error === "string") {
      // A key or quota problem: show the provider's reason so the user can fix their key.
      const kind = ERROR_KINDS.includes(data.kind) ? data.kind : "other";
      const message = short(scrubKeys(data.error, keys)) || "The AI provider refused the request.";
      throw new HttpError(422, message, { details: { kind } });
    }
    if (answer.status !== 200 || typeof data.answer !== "string") {
      throw new HttpError(502, `The AI service answered with status ${answer.status}.`, { code: "py_offline" });
    }

    const byVideo = new Map(context.map((c) => [c.videoId, c]));
    const citations = (Array.isArray(data.citations) ? data.citations : [])
      .filter((c) => isObj(c) && byVideo.has(c.video_id)) // only videos we sent: never trust a link from the model
      .slice(0, MAX_CITATIONS)
      .map((c) => {
        const sent = byVideo.get(c.video_id);
        const startSec = Number.isFinite(c.start_sec) && c.start_sec > 0 ? Math.floor(c.start_sec) : 0;
        return {
          videoId: c.video_id,
          title: sent.title,
          heading: short(text(c.heading), 200),
          startSec,
          url: citationUrl(sent.playlistId, c.video_id, startSec)
        };
      });
    return {
      answer: scrubKeys(data.answer, keys).slice(0, MAX_ANSWER_CHARS),
      found: data.found === true,
      citations,
      usedNotes: Number.isInteger(data.used_notes) && data.used_notes >= 0 ? data.used_notes : context.length,
      provider: typeof data.provider === "string" && data.provider ? short(data.provider, 40) : provider
    };
  }

  return { ask };
}
