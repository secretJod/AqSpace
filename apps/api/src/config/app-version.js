/* app-version.js - which release and which commit this API process is running.

   What:  resolves the app version (semver, kept identical in package.json, apps/api/package.json and
          apps/worker/pyproject.toml) and the short git commit, so prod and local can be compared at a
          glance on GET /api/v1/health.
   How it fits: load-config.js calls appVersion() and gitCommit() once at start.
   Read next: routes/health.js */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Length of the short commit id; the image build args and the deploy workflow use the same length. */
export const COMMIT_LENGTH = 12;

/**
 * The app version: APP_VERSION from the environment (set by the image build and the deploy workflow),
 * else the version in apps/api/package.json, else "unknown".
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function appVersion(env) {
  if (env.APP_VERSION) return env.APP_VERSION;
  try {
    return JSON.parse(fs.readFileSync(path.join(API_ROOT, "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The short git commit: GIT_COMMIT from the environment, else `git rev-parse` of the checkout (local
 * development), else "unknown" (for example inside an image built without the build arg).
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function gitCommit(env) {
  if (env.GIT_COMMIT) return env.GIT_COMMIT.slice(0, COMMIT_LENGTH);
  try {
    const out = execFileSync("git", ["rev-parse", `--short=${COMMIT_LENGTH}`, "HEAD"], {
      cwd: API_ROOT,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000
    });
    return out.toString().trim() || "unknown";
  } catch {
    return "unknown";
  }
}
