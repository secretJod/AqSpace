/* repository.js - the one object the rest of the app uses to read and write data.

   What:  createRepo(db) returns the user and session functions (users-repo.js). Playlists, progress, notes and
          AI keys live in each user's browser; what is left of them on the server is read once by
          services/migration-service.js and then deleted.
   How it fits: app.js creates it once; routes and services receive it as a parameter.
   Read next: db/users-repo.js */
import { createUsersRepo } from "./users-repo.js";

/**
 * Builds the repository.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {object} getUser, profile, upsertExternalUser, createSession, sessionUser, deleteSession
 */
export function createRepo(db) {
  return { ...createUsersRepo(db) };
}
