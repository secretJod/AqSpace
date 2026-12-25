/* auth-status.js - GET /api/v1/auth/status  (no login needed)

   What:  tells the UI whether someone is signed in, and whether their server-side data still has to move into
          the browser:
          { authMode: "local"|"google", signedIn, user: {id, name, email, picture} | null, loginUrl,
            migration: "pending"|"none", googleClientId: string | null, waitlist, signupOpen }.
          waitlist is true when this browser's last Google sign-in was refused because the sign-up cap
          (MAX_USERS) is reached; signupOpen says whether a new account could be created right now.
          googleClientId is the public OAuth client id (AUTH_MODE=google only). The browser uses it to ask
          Google for Drive app-data access itself; the server never sees that token or the synced data.
   How it fits: mounted in routes/index.js before the authentication middleware.
          resolveUser(req) returns the signed-in user id or null (google-auth's currentUser, or the local user).
   Read next: routes/me.js */
import { Router } from "express";

const LOGIN_URL = "/api/v1/auth/google/login";

/**
 * @param {object} repo  the repository (getUser, profile)
 * @param {"local" | "google"} authMode
 * @param {(req) => number | null} resolveUser  the signed-in user id for a request, or null
 * @param {(userId: number) => boolean} migrationPending  true while the user still has rows to move to the browser
 * @param {string | null} [googleClientId]  the public OAuth client id, or null when not in google mode
 * @param {object} [signup]
 * @param {(req) => boolean} [signup.waitlisted]  true when this browser was turned away by the sign-up cap
 * @param {() => boolean} [signup.open]  true while new accounts can still be created
 * @returns {import("express").Router}
 */
export function authStatusRoutes(
  repo,
  authMode,
  resolveUser,
  migrationPending,
  googleClientId = null,
  { waitlisted = () => false, open = () => true } = {}
) {
  const router = Router();
  /** GET /auth/status - {authMode, signedIn, user, loginUrl, migration, googleClientId, waitlist, signupOpen}.
      Never fails with 401: signed out is a normal answer. waitlist is only ever true while signed out. */
  router.get("/auth/status", (req, res) => {
    const uid = resolveUser(req);
    const user = uid ? repo.getUser(uid) : null;
    res.json({
      waitlist: !user && waitlisted(req),
      signupOpen: open(),
      authMode,
      signedIn: !!user,
      user: user ? repo.profile(user) : null,
      loginUrl: LOGIN_URL,
      migration: user && migrationPending(user.id) ? "pending" : "none",
      googleClientId: authMode === "google" && googleClientId ? googleClientId : null
    });
  });
  return router;
}
