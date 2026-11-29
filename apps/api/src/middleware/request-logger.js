/* request-logger.js - one console line per request: "GET /api/v1/notes/:id 200 4ms".

   What:  logs method, path (no query string), status and time - and nothing else.
   Privacy: the line is built from an allowlist of request fields (LOGGED_FIELDS). Headers are not on it, so the
          AI key headers (X-AQ-AI-Key, X-AQ-Groq-Key), cookies and authorization never reach the log; bodies are
          never read here either. Add a field only if it can never carry a secret.
   How it fits: app.js adds it when config.log is true (LOG=0 turns it off).
   Read next: middleware/error-handler.js */

/** The only request fields that are ever printed. */
export const LOGGED_FIELDS = Object.freeze(["method", "path", "status", "ms"]);

/** Middleware: logs one line when the response is finished. Query strings are left out because they can hold ids. */
export function requestLogger(req, res, next) {
  const startedAt = Date.now();
  if (req.path.startsWith("/dev/api/")) return next(); // tracker polling would flood the console
  res.on("finish", () => {
    const line = {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      status: res.statusCode,
      ms: `${Date.now() - startedAt}ms`
    };
    console.log(LOGGED_FIELDS.map((f) => line[f]).join(" "));
  });
  next();
}
