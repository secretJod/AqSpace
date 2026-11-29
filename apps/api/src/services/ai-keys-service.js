/* ai-keys-service.js - which AI provider a request may use, key tests, and the one-time export of saved keys.

   What:  - requireKey(provider, apiKey, task): a request may go ahead with the user's own key (sent in a header),
            or without one when the provider needs no key or the worker has its own server key for it
            (GET {pyUrl}/api/providers, cached); otherwise 409 "ai_key_required";
          - testKey(provider, key): asks the worker whether a key works (POST {pyUrl}/api/keys/test); nothing is stored;
          - exportKeys(userId): decrypts the keys a user saved on the server before keys moved into the browser,
            for the migration export only.
   Safety: keys live in the user's browser. They reach this service in memory for one request and are never
          stored, logged, put in a URL or echoed back (only last4).
   How it fits: created in app.js; used by routes/ai.js, the notes / smart / assistant services and the migration.
   Read next: routes/ai.js */
import { HttpError, bad } from "../utils/http-errors.js";
import { isObj } from "../utils/validate.js";
import { scrubKeys } from "../utils/ai-key-headers.js";
import { short } from "./job-helpers.js";
import { createKeyBox } from "./key-box.js";

// ---------------------------------------------------------------------------
// 1. Providers
// ---------------------------------------------------------------------------

/** Providers that take a user's own key, in display order. Other providers (the local model) need no key. */
export const PROVIDERS = [
  { id: "gemini", label: "Google Gemini" },
  { id: "groq", label: "Groq" },
  { id: "nvidia", label: "NVIDIA Nemotron" },
  { id: "xai", label: "xAI Grok" },
  { id: "huggingface", label: "Hugging Face" }
];
const BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]));
const ERROR_KINDS = ["invalid", "quota", "network", "other"];

/** True for a provider that takes a user key. */
export const isKeyProvider = (id) => typeof id === "string" && BY_ID.has(id);

// ---------------------------------------------------------------------------
// 2. The service
// ---------------------------------------------------------------------------

/**
 * Builds the AI keys service.
 *
 * @param {object} deps
 * @param {import("node:sqlite").DatabaseSync} deps.db
 * @param {object} deps.py      the worker client (services/worker-client.js)
 * @param {object} deps.config  uses keySecret / keySecretFile, ai timings, pyProvider and pySmartProvider
 * @param {() => number} [deps.clock]  current time in ms
 * @returns {{ requireKey: Function, testKey: Function, exportKeys: Function, defaults: object }}
 */
export function createAiKeysService({ db, py, config, clock = Date.now }) {
  const ai = config.ai;
  const defaults = { notes: config.pyProvider, smart: config.pySmartProvider, assistant: "groq" };
  let box = null; // built on first export: most deployments never need the old master secret again

  // ---- worker: which providers have a server key (cached) ------------------

  let serverKeyCache = null; // { at, flags: Map(id -> bool) }

  /** Map provider id -> the worker has its own key. Cached for ai.providersCacheMs.
      A failed lookup is not cached; an unreachable worker throws its 503. */
  async function serverKeys() {
    if (serverKeyCache && clock() - serverKeyCache.at < ai.providersCacheMs) return serverKeyCache.flags;
    const answer = await py.json("/api/providers", { timeout: ai.providersTimeoutMs });
    if (answer.status !== 200 || !isObj(answer.json) || !Array.isArray(answer.json.providers)) return new Map();
    const flags = new Map(answer.json.providers.filter(isObj).map((p) => [String(p.id), p.server_key === true]));
    serverKeyCache = { at: clock(), flags };
    return flags;
  }

  /**
   * Checks that a request for `task` on `provider` can run. A user key always can; without one the worker must
   * have a server key for the provider (or the provider takes no key at all).
   *
   * @param {string} provider
   * @param {string | null} apiKey  the key from the X-AQ-AI-Key header
   * @param {string} task  "notes" | "smart" | "assistant" (only for the error details)
   * @throws {HttpError} 409 code "ai_key_required" {provider, task}; 503 py_offline
   */
  async function requireKey(provider, apiKey, task) {
    if (apiKey || !isKeyProvider(provider)) return;
    const flags = await serverKeys();
    if (flags.get(provider) === true) return;
    throw new HttpError(409, `Connect ${BY_ID.get(provider).label} to use this feature.`, {
      code: "ai_key_required",
      details: { provider, task }
    });
  }

  // ---- worker: test a key --------------------------------------------------

  /**
   * POST /ai/keys/:provider/test - asks the worker whether a key works. Nothing is stored.
   *
   * @returns {Promise<{provider, connected, last4, status: "ok"|"failing", error?, kind?}>}
   * @throws {HttpError} 400 unknown provider / missing key, 429 too many tests, 502 worker unreachable or broken
   */
  async function testKey(provider, key) {
    if (!isKeyProvider(provider)) throw bad("Unknown AI provider.");
    if (!key) throw bad("Send the key in the X-AQ-AI-Key header.");
    let answer;
    try {
      answer = await py.json("/api/keys/test", {
        method: "POST",
        timeout: ai.testTimeoutMs,
        body: { provider, api_key: key }
      });
    } catch {
      throw new HttpError(
        502,
        "The AI service is not running, so the key could not be tested. Start it and try again.",
        { code: "py_offline" }
      );
    }
    const clean = (s, fallback) => short(scrubKeys(s || fallback, { apiKey: key }), 300);
    if (answer.status === 429)
      throw new HttpError(429, "Too many key tests. Wait a moment and try again.", { retryAfter: 10 });
    if (answer.status === 400) throw bad(clean(answer.json && answer.json.error, "The AI service refused that key."));
    if (answer.status !== 200 || !isObj(answer.json))
      throw new HttpError(502, `The AI service answered with status ${answer.status}.`);
    const view = { provider, connected: true, last4: key.slice(-4) };
    if (answer.json.ok === true) return { ...view, status: "ok" };
    const kind = ERROR_KINDS.includes(answer.json.kind) ? answer.json.kind : "other";
    return { ...view, status: "failing", error: clean(answer.json.error, "The key did not work."), kind };
  }

  // ---- migration: keys saved on the server before they moved to the browser --

  /**
   * The user's saved keys, decrypted for the one-time migration export. A row that cannot be decrypted
   * (wrong master secret, damaged row) is left out: the user connects that provider again in the browser.
   *
   * @param {number} userId
   * @returns {{provider: string, key: string, last4: string, status: string}[]}
   */
  function exportKeys(userId) {
    const rows = db.prepare("SELECT * FROM ai_keys WHERE user_id = ? ORDER BY provider").all(userId);
    if (!rows.length) return [];
    box = box || createKeyBox({ secret: config.keySecret, secretFile: config.keySecretFile });
    const out = [];
    for (const row of rows) {
      try {
        const key = box.decrypt(row, `${userId}:${row.provider}`);
        out.push({ provider: row.provider, key, last4: row.last4, status: row.status });
      } catch {
        /* never log details: they could hint at the key */
      }
    }
    return out;
  }

  return { requireKey, testKey, exportKeys, defaults };
}
