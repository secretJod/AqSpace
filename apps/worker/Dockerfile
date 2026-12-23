# Lecture Notes AI (Flask notes worker). Binds 127.0.0.1:${LNA_PORT:-5055} by design;
# aq-api joins this container's network namespace (network_mode: service:notes-ai).
FROM python:3.12-slim

ENV PYTHONUTF8=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    LNA_PORT=5055 \
    LNAI_BROWSER=/usr/local/bin/chromium-nosandbox

# Headless Chromium for PDF rendering, ffmpeg for caption-less videos.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium ffmpeg fonts-liberation ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Chrome running as root in a container needs --no-sandbox; /dev/shm is small in Docker.
RUN printf '#!/bin/sh\nexec chromium --no-sandbox --disable-dev-shm-usage "$@"\n' > /usr/local/bin/chromium-nosandbox \
 && chmod +x /usr/local/bin/chromium-nosandbox

WORKDIR /app
COPY . /app
# The "whisper" extra minus imageio-ffmpeg: its 125 MB static ffmpeg is never used here, because
# the apt ffmpeg above is on PATH and the worker prefers PATH. Keep the version in step with pyproject.
RUN pip install ".[web]" "faster-whisper>=1.0"

# Hugging Face client state stays in the bind-mounted data dir, never in ~/.cache/huggingface.
ENV HF_HOME=/app/.data/hf

# Release identity for the worker's health. Declared last so a new commit only rebuilds this layer.
#   docker build --build-arg GIT_COMMIT=$(git rev-parse --short=12 HEAD) ...
ARG APP_VERSION=""
ARG GIT_COMMIT=""
ENV APP_VERSION=$APP_VERSION GIT_COMMIT=$GIT_COMMIT

WORKDIR /app/backend
EXPOSE 5055
CMD ["python", "run.py"]
