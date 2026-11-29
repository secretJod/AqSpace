/* validate.js - checks and cleans data sent by clients.

   What:  small functions that either return a clean value or throw a 400 (HttpError).
   How it fits: used by routes (ids in the URL, query values) and by the services (request bodies).
   Read next: utils/ai-key-headers.js */
import { bad, HttpError } from "./http-errors.js";

// ---------------------------------------------------------------------------
// 1. Limits and patterns
// ---------------------------------------------------------------------------

/* Size limits for user text. They keep worker prompts small and match what the UI can show. */
export const LIMITS = { name: 60, title: 150, channel: 80, maxSec: 360000 };

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/; // a YouTube video id
export const LIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/; // a YouTube playlist id (list=...)
export const JOB_ID_RE = /^[a-f0-9]{32}$/; // a job id from the Python worker
export const CACHE_KEY_RE = /^[a-f0-9]{64}$/; // a notes cache key (sha256 hex, computed only by the worker)
export const LANGUAGE_RE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/; // BCP 47 shape after normalisation ("en", "pt-br")
export const PROVIDER_RE = /^[a-z0-9_-]{1,40}$/; // an AI provider id ("gemini", "groq", "local")
export const MODEL_RE = /^[A-Za-z0-9_.:/@-]{1,120}$/; // a provider's model name

// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

// ---------------------------------------------------------------------------
// 2. Basic helpers
// ---------------------------------------------------------------------------

/** True for a plain object (not null, not an array). */
export const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** Text without control characters, trimmed. Non-strings become "". */
export function text(x) {
  return typeof x === "string" ? x.replace(CONTROL_CHARS, " ").trim() : "";
}

// ---------------------------------------------------------------------------
// 3. Ids, languages, providers (throw a 400 when invalid)
// ---------------------------------------------------------------------------

/** A YouTube video id (11 characters), or a 400. */
export function videoId(x) {
  if (typeof x !== "string" || !VIDEO_ID_RE.test(x)) throw bad("Video id must be an 11-character YouTube id.");
  return x;
}

/**
 * The language notes are written in, normalised the same way the worker's cache key does it:
 * trimmed, lower case, "_" becomes "-". Missing or empty means "en".
 *
 * @param {unknown} x
 * @returns {string}
 * @throws {HttpError} 400 code "invalid_language"
 */
export function language(x) {
  const cleaned = typeof x === "string" ? x.trim().toLowerCase().replace(/_/g, "-") : x == null ? "" : null;
  if (cleaned === "") return "en";
  if (cleaned === null || cleaned.length > 35 || !LANGUAGE_RE.test(cleaned))
    throw new HttpError(400, "Unsupported language code.", { code: "invalid_language" });
  return cleaned;
}

/** An AI provider id, or `fallback` when missing; anything malformed is a 400. */
export function provider(x, fallback) {
  if (x == null || x === "") return fallback;
  if (typeof x !== "string" || !PROVIDER_RE.test(x)) throw bad("Unknown AI provider.");
  return x;
}

/** An optional model name ("" when missing), or a 400. */
export function model(x) {
  if (x == null || x === "") return "";
  if (typeof x !== "string" || !MODEL_RE.test(x)) throw bad("Invalid model name.");
  return x;
}

// ---------------------------------------------------------------------------
// 4. Durations
// ---------------------------------------------------------------------------

/** Seconds from a number or "m:ss" / "h:mm:ss" / "" (0 = unknown). Invalid input -> 0. */
export function durationSec(x) {
  if (typeof x === "number") return Number.isFinite(x) && x > 0 && x < LIMITS.maxSec ? Math.floor(x) : 0;
  if (typeof x !== "string") return 0;
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})$/.exec(x.trim());
  if (!match) return 0;
  const hours = Number(match[1] || 0),
    minutes = Number(match[2]),
    seconds = Number(match[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return total > 0 && total < LIMITS.maxSec ? total : 0;
}
