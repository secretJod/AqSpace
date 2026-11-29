/* job-helpers.js - small tools shared by the notes, smart, assistant and AI keys services.

   What:  safe short text, and turning a worker "start job" error into an HttpError.
   How it fits: imported by services/notes-service.js, services/smart-service.js and others.
   Read next: services/notes-service.js */
import { HttpError } from "../utils/http-errors.js";

// ---------------------------------------------------------------------------
// 1. Text
// ---------------------------------------------------------------------------

/** Any value -> a single-line string of at most n characters (worker messages go into the UI). */
export const short = (s, n = 300) =>
  String(s ?? "")
    // eslint-disable-next-line no-control-regex -- worker text must not break the UI's one-line status
    .replace(/[\u0000-\u001f]/g, " ")
    .slice(0, n);

// ---------------------------------------------------------------------------
// 2. Worker answers to "start a job"
// ---------------------------------------------------------------------------

/** A 4xx (not 404) from the worker means "your input was refused" -> 422; anything else -> 502. */
export function startFailedError(response, fallbackMessage) {
  const message = short(response.json && response.json.error) || fallbackMessage;
  const clientProblem = response.status >= 400 && response.status < 500 && response.status !== 404;
  return new HttpError(clientProblem ? 422 : 502, message);
}
