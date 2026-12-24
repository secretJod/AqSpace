# Production deployment

AQspace production runs on a self-hosted server and deploys itself from GitHub.

```
push ──▶ preview/latest ──merge──▶ main ──▶ CI (GitHub cloud) ──pass──▶ Deploy (self-hosted runner)

visitor ──▶ https://aqspace.<you>.workers.dev  (Cloudflare Worker, the public address)
              ──forwards──▶ zrok reserved share (fixed https name)
                              ──▶ zrok agent on the server ──▶ API on the server's loopback
```

- **Release = push to `main`.** `preview/latest` is the integration branch. Merging it into `main`
  deploys it. You can also redeploy any commit with Actions > Deploy > Run workflow.
- **Deploy job** (`.github/workflows/deploy.yml`) runs on a self-hosted runner on the production
  server. It writes the env files from the GitHub **production** environment secrets, then hands over
  to the server's release manager. The manager builds the images, tags them `aqspace-*:<sha>`, starts
  them, waits for `/api/v1/health`, and **rolls back automatically** if the new release is unhealthy.
- **Public serving**: the Cloudflare Worker address is the one users open. It forwards every request
  to a zrok reserved share, whose name never changes, and a zrok agent on the server passes the traffic
  to the API on loopback. Nothing on the server is published to the network directly. zrok forwards
  the visitor's `Host` header unchanged, so the API must list that name in `PUBLIC_HOSTS`, otherwise
  its host guard answers 403.
- **Overlay**: `deploy/docker-compose.prod.yml` moves all state to a data folder outside the
  checkout, adds restart policies and memory limits, turns off `/dev`, allows writes only from the
  public Worker origin, and passes `PUBLIC_HOSTS` to the API.

## Configuration (GitHub > Settings > Environments > production)

| kind | name | notes |
|---|---|---|
| secret | `GEMINI_API_KEY`, `GROQ_API_KEY` (+ optional `NVIDIA_API_KEY`, `XAI_API_KEY`, `HF_TOKEN`) | AI providers |
| secret | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET` | needed when `AUTH_MODE=google` |
| variable | `AUTH_MODE` | `google` (recommended for a public URL) or `local` |
| variable | `PUBLIC_ORIGIN` | `https://aqspace.<subdomain>.workers.dev`, the page origin allowed to write |
| variable | `PUBLIC_HOSTS` | comma-separated exact host names the edge forwards unchanged, e.g. `<name>.shares.zrok.io`; no wildcards. Empty when the edge rewrites `Host` to localhost |
| variable | `PY_NOTES_PROVIDER` | `gemini` (default) |
| variable | `NOTES_CACHE_REPO` | `<owner>/<dataset>` of the shared notes cache; with `HF_TOKEN` it turns the cache on (worker only) |

The workflow also sets `APP_VERSION` (from `package.json`) and `GIT_COMMIT` (12-character commit) for
both containers, so `/api/v1/health` shows which release is running. The worker keeps the Hugging Face
client state and the upload outbox in `<data dir>/hf` and `<data dir>/notes-cache`.

Google sign-in: add `<PUBLIC_ORIGIN>/api/v1/auth/google/callback` to the OAuth client's redirect URIs.

## Operating it

Status, logs, rollbacks and backups are handled on the server by its release manager. Its runbook is
kept with the server, not in this repository.

## Production settings and secrets

The deploy workflow reads its settings from this repo's GitHub `production` environment. They are
managed from a local, git-ignored file:

1. Copy `deploy/env.production.example` to `deploy/.env.production` and fill in the values.
2. Run `scripts/push-prod-env.sh` to upload them (`--clean` also deletes secrets missing from the file).
3. Re-run the Deploy workflow (`scripts/gh.sh workflow run Deploy --ref main`) so the app picks them up.

Lines under `# [secrets]` become hidden environment secrets; lines under `# [variables]` become
visible environment variables. Never commit `deploy/.env.production`.
