# Build context = repo root:  docker build -f apps/api/Dockerfile .
FROM node:24-alpine
WORKDIR /app/api
COPY apps/api/package.json apps/api/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY apps/api/ ./
COPY apps/web/ /app/web/
RUN mkdir -p /app/api/data && chown -R node:node /app/api/data
ENV HOST=0.0.0.0 PORT=5180 NODE_ENV=production
# Release identity for GET /api/v1/health. Declared last so a new commit only rebuilds this layer.
#   docker build --build-arg GIT_COMMIT=$(git rev-parse --short=12 HEAD) ...
ARG APP_VERSION=""
ARG GIT_COMMIT=""
ENV APP_VERSION=$APP_VERSION GIT_COMMIT=$GIT_COMMIT
USER node
EXPOSE 5180
CMD ["node", "src/server.js"]
