/* security-headers.js - security response headers for every reply (written by hand, no helmet).

   What:  sets nosniff, frame options, referrer policy, CORP/COOP, permissions policy and a
          Content-Security-Policy (CSP). /api/* replies get a strict CSP and Cache-Control: no-store.
   How it fits: the first middleware in app.js. The /dev router replaces the CSP with its own (dev/dev-router.js).
   Read next: middleware/local-only.js */

// ---------------------------------------------------------------------------
// 1. Content-Security-Policy values
// ---------------------------------------------------------------------------

/**
 * The UI is plain JS + Google Fonts + YouTube embeds/thumbnails/oEmbed + Google profile pictures, plus Google
 * Identity Services and the Drive API: the browser syncs the user's data to their own Drive app-data folder
 * directly, so accounts.google.com (GIS script, its stylesheet and consent frame) and the googleapis token and
 * Drive endpoints must be reachable. Nothing else is allowed.
 */
const CSP_APP = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com https://s.ytimg.com https://accounts.google.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://i.ytimg.com https://img.youtube.com https://*.ytimg.com https://*.ggpht.com https://lh3.googleusercontent.com",
  "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com https://accounts.google.com",
  "connect-src 'self' https://www.youtube.com https://www.googleapis.com https://oauth2.googleapis.com https://accounts.google.com",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join("; ");

/** JSON answers never need to load anything. */
const CSP_API = "default-src 'none'; frame-ancestors 'self'";

// ---------------------------------------------------------------------------
// 2. The middleware
// ---------------------------------------------------------------------------

/** Middleware: sets the headers above on every response, before any route can write a body. */
export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  // Google Identity Services opens its consent popup and reads the result through window.opener,
  // which "same-origin" would cut off; "same-origin-allow-popups" keeps isolation for everything else.
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");

  const isApi = req.path.startsWith("/api/");
  res.setHeader("Content-Security-Policy", isApi ? CSP_API : CSP_APP);
  if (isApi) res.setHeader("Cache-Control", "no-store");
  next();
}
