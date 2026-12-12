# syntax=docker/dockerfile:1
# Digital worker image. Override when docker.io is not reachable, for example:
#   docker build --build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim .
ARG BASE_IMAGE=node:22-bookworm-slim

FROM ${BASE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --no-audit --no-fund
COPY src/ src/
RUN npm run build

FROM ${BASE_IMAGE} AS deps
WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM ${BASE_IMAGE}
ENV NODE_ENV=production \
    TAIYIFLOW_WORKER_CONFIG=/config/worker.yml
RUN groupadd --gid 10001 taiyiflow \
    && useradd --uid 10001 --gid taiyiflow --no-create-home \
       --home-dir /var/lib/taiyiflow/worker --shell /usr/sbin/nologin taiyiflow \
    && mkdir -p /app /config /extensions /var/lib/taiyiflow/worker /var/lib/taiyiflow/state \
    && chown -R taiyiflow:taiyiflow /var/lib/taiyiflow
WORKDIR /app
COPY --from=deps /deps/node_modules ./node_modules
COPY --from=build /src/dist/ ./dist/
COPY package.json ./
# Mount the real configuration over /config/worker.yml; the bundled file is the template.
COPY deploy/worker.yml /config/worker.yml
COPY deploy/worker-extensions.mjs /extensions/worker-extensions.mjs
USER taiyiflow
# worker.yml sets health_check.host: 0.0.0.0 so that a published port reaches the endpoint.
EXPOSE 8081
VOLUME ["/var/lib/taiyiflow/worker", "/var/lib/taiyiflow/state"]
STOPSIGNAL SIGTERM
# Arguments are appended, so `--config /config/production.yml` overrides the bundled template.
ENTRYPOINT ["node", "dist/worker/cli.js"]
