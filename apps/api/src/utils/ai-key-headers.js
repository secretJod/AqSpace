/* ai-key-headers.js - reads the user's AI keys from the request headers, and scrubs them from any text.

   What:  the browser keeps its AI keys and sends them with each request that needs one:
            X-AQ-AI-Key    the key for the chosen provider
            X-AQ-Groq-Key  only when a Groq transcription fallback key is wanted
          readAiKeys(req) returns them (validated), scrubKeys() removes them from text the user or a log may see.
   Why headers: a key in a header is never part of a body the API might echo in an error, store or forward to the
          dev tracker, and never part of a URL. The request logger and the tracker print no headers at all.
   Transport: a key may only travel over HTTPS (the tunnel) or straight from this machine. A key header on a
          plain-http request that came through a proxy is refused with 400 "insecure_transport".
   How it fits: used by the notes, smart, assistant and key-test routes and by the migration export.
   Read next: services/notes-service.js */
import { HttpError, bad } from "./http-errors.js";
import { viaProxy } from "../middleware/local-only.js";

/** Header names (Node lower-cases them). */
export const AI_KEY_HEADER = "x-aq-ai-key";
export const GROQ_KEY_HEADER = "x-aq-groq-key";
/** What a key must look like before it is sent anywhere (no spaces, sensible length). */
export const KEY_RE = /^[A-Za-z0-9_\-.]{20,200}$/;

/**
 * True when the request reached us over HTTPS or directly from this machine.
 * hostGuard already limits Host to localhost; a request without proxy headers is a local one. Through the tunnel
 * Cloudflare reports the visitor's scheme in X-Forwarded-Proto and CF-Visitor.
 *
 * @param {import("express").Request} req
 * @returns {boolean}
 */
export function isSecureTransport(req) {
  if (!viaProxy(req)) return true;
  const h = req.headers;
  const proto = String(h["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (proto) return proto === "https";
  return /"scheme"\s*:\s*"https"/i.test(String(h["cf-visitor"] || ""));
}

/**
 * Refuses the request unless it arrived over a secure transport (see isSecureTransport).
 *
 * @param {import("express").Request} req
 * @throws {HttpError} 400 code "insecure_transport"
 */
export function requireSecureTransport(req) {
  if (!isSecureTransport(req))
    throw new HttpError(400, "AI keys can only be sent over HTTPS.", { code: "insecure_transport" });
}

function readOne(req, name) {
  const raw = req.headers[name];
  if (raw === undefined || raw === "") return null;
  const value = Array.isArray(raw) ? "" : String(raw).trim();
  if (!KEY_RE.test(value)) throw bad("That does not look like an API key. Copy the whole key and paste it again.");
  return value;
}

/**
 * The AI keys sent with this request. Both are optional: a cache hit or a provider with a server key needs none.
 *
 * @param {import("express").Request} req
 * @returns {{ apiKey: string | null, groqKey: string | null }}
 * @throws {HttpError} 400 for a malformed key, 400 "insecure_transport" for a key over plain http through a proxy
 */
export function readAiKeys(req) {
  const apiKey = readOne(req, AI_KEY_HEADER);
  const groqKey = readOne(req, GROQ_KEY_HEADER);
  if (apiKey || groqKey) requireSecureTransport(req);
  return { apiKey, groqKey };
}

/**
 * Replaces every occurrence of the given keys in a text with "[key]". The worker scrubs keys itself; this is the
 * second line of defence for any worker or provider message that is shown to the user.
 *
 * @param {unknown} text
 * @param {{ apiKey?: string | null, groqKey?: string | null }} keys
 * @returns {string}
 */
export function scrubKeys(text, keys = {}) {
  let out = String(text ?? "");
  for (const key of [keys.apiKey, keys.groqKey]) if (key) out = out.split(key).join("[key]");
  return out;
}
