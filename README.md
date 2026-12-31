# AQspace

[![Live app](https://img.shields.io/badge/live-aqspace.karanupadhyay1220.workers.dev-2ea44f?logo=cloudflare&logoColor=white)](https://aqspace.karanupadhyay1220.workers.dev)
[![CI](https://github.com/secretJod/AqSpace/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/secretJod/AqSpace/actions/workflows/ci.yml)
[![Deploy](https://github.com/secretJod/AqSpace/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/secretJod/AqSpace/actions/workflows/deploy.yml)
![Node 24](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)
![Python 3.12](https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white)
![Docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)

AQspace turns YouTube lectures into hand-drawn "field notebook" study notes, as a web page and a PDF. Paste a video or a playlist, watch it inside the app, and read the notes beside the video. Notes are written by Google Gemini by default, with automatic fallback to other providers when it is unavailable.

## Demo

![AQspace demo: import a playlist, read the notes beside the video, ask the AI assistant, jump to the cited moment](docs/demo/aqspace-demo.gif)

A real run of the app: it opens on the dashboard, imports a YouTube playlist, opens the notes for a lecture, asks the assistant a question and follows its citation to the exact moment in the video, then shows the dashboard's progress panels and the Settings page for your own AI keys. [Watch the full-quality video (MP4)](docs/demo/aqspace-demo.mp4).

In this recording the notes were already in the cache, so they appear at once. Notes for a new video usually take a few minutes.

**Live app: https://aqspace.karanupadhyay1220.workers.dev** (sign in with Google; every account gets its own private workspace).

## Features

- **Lecture notes:** paste a YouTube video or playlist and get notebook-style notes as a web page and a PDF, for videos up to 24 hours.
- **Watch and read together:** the player and the notes side by side, with watch progress per video and playlist.
- **Smart arrange:** puts a playlist into a sensible learning order.
- **AI assistant:** ask questions and get answers from your own notes, with links to the exact moment in the video.
- **Bring your own key:** add your own AI provider key on the Settings page; it is stored encrypted.
- **Private workspaces:** Google sign-in, and each account sees only its own playlists and notes.


## Quick start

You need Docker Desktop (or another Docker engine with Compose).

1. Add an AI key. Copy `apps/worker/backend/.env.example` to `apps/worker/backend/.env` and set `GEMINI_API_KEY`. That is enough for the default setup.
2. Start everything:
   ```bash
   docker compose up --build
   ```
   The first build is slow (it installs Chromium, ffmpeg and Whisper). Later starts are fast.
3. Open http://localhost:5180

Stop with `docker compose down`. Follow the logs with `docker compose logs -f notes-ai aq-api`.

Everything the app creates stays inside this folder. `scripts/nuke.sh` removes all of it, including the containers and images.

## Project layout

| Path | What it is |
|---|---|
| [`apps/api/`](apps/api/README.md) | Node 24 and Express: the HTTP API, sign-in and the SQLite database. Serves the web app on port 5180. |
| [`apps/worker/`](apps/worker/README.md) | Python 3.12 and Flask: transcripts, AI notes and PDF rendering. Internal port 5055, never exposed. |
| [`apps/web/`](apps/web/README.md) | The browser app: plain HTML, CSS and JavaScript with no build step. |
| `scripts/` | Developer and operations scripts: `nuke.sh`, `backup-db.sh`, `deploy.sh`, `secret-scan.sh`. |
| `docs/` | Documentation. |

Each app's README explains how it works and how to add a feature to it.

## Running the checks

From the repository root:

```bash
npm test               # API tests and worker tests
npm run lint           # ESLint (api, web) and Ruff (worker)
npm run format:check   # Prettier (api, web) and Ruff format (worker)
```

The worker checks use its virtual environment. Create it once:

```bash
python3.12 -m venv apps/worker/.venv
apps/worker/.venv/bin/pip install -e "apps/worker[web,dev]"
```

You can also run one app at a time, for example `npm --prefix apps/api test`. CI runs the same checks on every push.

## Configuration

Settings and keys live in `.env` files, which are never committed. Copy each `.env.example` and fill it in.

| File | What goes there |
|---|---|
| `apps/worker/backend/.env` | AI provider keys: `GEMINI_API_KEY` (default), and optionally `GROQ_API_KEY`, `NVIDIA_API_KEY` and a Colab endpoint. |
| `.env` (repository root) | Sign-in settings for the API: `AUTH_MODE`, the Google OAuth client and `SESSION_SECRET`. |

To change the notes provider, set `PY_NOTES_PROVIDER` (`gemini`, `local` or `groq`) in your shell before `docker compose up`. The `local` provider expects a llama.cpp `llama-server` running on the host at port 8081.

Back up your `.env` files before deleting the repository, and run `scripts/secret-scan.sh` before pushing.

## Public link for local development (optional)

For a quick test from another device, a Cloudflare quick tunnel gives your local app a temporary public HTTPS address (production does not use this; see Deployment):

```bash
docker compose --profile tunnel up --build
docker compose logs tunnel | grep trycloudflare.com
```

Only port 5180 is exposed, and the address changes on every restart. Unless Google sign-in is on, anyone with the link can use the app and your AI keys. Stop it with `docker compose stop tunnel`.

## Google sign-in (optional)

By default the app runs as a single local user. To turn on Google sign-in:

1. In Google Cloud Console (APIs & Services > Credentials), create a Web OAuth client and add the redirect URI `http://localhost:5180/api/v1/auth/google/callback`.
2. Copy `.env.example` to `.env` and set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` and `SESSION_SECRET` (`openssl rand -hex 32`).
3. Set `AUTH_MODE=google` in the same file.
4. Run `docker compose up -d` to restart the API with the new settings.

A quick tunnel address changes on every restart, so sign-in through a tunnel needs a fixed hostname.

## Documentation

- [Architecture](docs/architecture.md): how the services fit together and how a request flows through them.
- [Adding a feature](docs/adding-a-feature.md): a walkthrough across the API, worker and web app.
- [Notes schema](apps/worker/docs/notes-schema.md): the JSON the AI writes and the renderer reads.

## Deployment

Every merge to `main` runs CI, then the Deploy workflow on a self-hosted runner ships the app to production automatically, with a health check and automatic rollback. Production is served through a zrok reserved share with a fixed name; the public `workers.dev` address forwards to it, and the API accepts that share's host name through `PUBLIC_HOSTS`. Production settings are managed with `scripts/push-prod-env.sh`; see [`deploy/README.md`](deploy/README.md).
