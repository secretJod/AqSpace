# Production deployment (prod-mac)

AQspace production runs on a dedicated Mac ("prod-mac") and deploys itself from GitHub.

```
dev Mac ──push──▶ preview/latest ──merge──▶ main ──▶ CI (GitHub cloud) ──pass──▶ Deploy (runner ON prod-mac)
                                                                                  │
   https://aqspace.<you>.workers.dev ◀── Cloudflare Worker ◀── quick tunnel ◀── 127.0.0.1:8200 (Colima)
```

- **Release = push to `main`.** `preview/latest` is the integration branch. Merging it into `main`
  deploys it. You can also redeploy any commit with Actions > Deploy > Run workflow.
- **Deploy job** (`.github/workflows/deploy.yml`) runs on the self-hosted runner labelled
  `prod-aqspace`. It writes the env files from the GitHub **production** environment secrets, then calls
  prod-mac's release manager. The manager builds the images natively (arm64), tags them
  `aqspace-*:<sha>`, starts them, waits for `/api/v1/health`, and **rolls back automatically** if the
  new release is unhealthy.
- **Overlay**: `deploy/docker-compose.prod.yml` moves all state to `/Users/deploy/prod/data/aqspace`,
  adds restart policies and memory limits, turns off `/dev`, and allows writes only from the public
  Worker origin.

## Configuration (GitHub > Settings > Environments > production)

| kind | name | notes |
|---|---|---|
| secret | `GEMINI_API_KEY`, `GROQ_API_KEY` (+ optional `NVIDIA_API_KEY`, `XAI_API_KEY`, `HF_TOKEN`) | AI providers |
| secret | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET` | needed when `AUTH_MODE=google` |
| variable | `AUTH_MODE` | `google` (recommended for a public URL) or `local` |
| variable | `PUBLIC_ORIGIN` | `https://aqspace.<subdomain>.workers.dev` |
| variable | `PY_NOTES_PROVIDER` | `gemini` (default) |
| variable | `NOTES_CACHE_REPO` | `karanDevSu/aqspace-notes-cache`, the shared notes cache; with `HF_TOKEN` it turns the cache on (worker only) |

The workflow also sets `APP_VERSION` (from `package.json`) and `GIT_COMMIT` (12-character commit) for
both containers, so `/api/v1/health` shows which release is running. The worker keeps the Hugging Face
client state and the upload outbox in `<data dir>/hf` and `<data dir>/notes-cache`.

Google sign-in: add `<PUBLIC_ORIGIN>/api/v1/auth/google/callback` to the OAuth client's redirect URIs.

## Operating it

Use `ssh deploy@prod-mac`, then `prodctl status`, `prodctl logs aqspace`, `prodctl rollback aqspace`, or `prodctl backup`.
The full runbook lives on prod-mac in `~/prod/docs/` (owner: secret).

## Production settings and secrets

The deploy workflow reads its settings from this repo's GitHub `production` environment. They are
managed from a local, git-ignored file:

1. Copy `deploy/env.production.example` to `deploy/.env.production` and fill in the values.
2. Run `scripts/push-prod-env.sh` to upload them (`--clean` also deletes secrets missing from the file).
3. Re-run the Deploy workflow (`scripts/gh.sh workflow run Deploy --ref main`) so the app picks them up.

Lines under `# [secrets]` become hidden environment secrets; lines under `# [variables]` become
visible environment variables. Never commit `deploy/.env.production`.
