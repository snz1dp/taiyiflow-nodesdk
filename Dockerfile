# syntax=docker/dockerfile:1
# Digital worker image. Defaults to mirrors reachable from mainland China; override for other
# networks, for example:
#   docker build --build-arg BASE_IMAGE=node:22-bookworm-slim \
#                --build-arg NPM_REGISTRY=https://registry.npmjs.org/ .
# 无头浏览器需要 --build-arg INSTALL_CHROMIUM=true（与 Java SDK 一致），默认不带。
ARG BASE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim
ARG NPM_REGISTRY=https://registry.npmmirror.com/
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright

FROM ${BASE_IMAGE} AS build
ARG NPM_REGISTRY
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm config set registry "${NPM_REGISTRY}" && npm ci --no-audit --no-fund
COPY src/ src/
RUN npm run build

FROM ${BASE_IMAGE} AS deps
ARG NPM_REGISTRY
WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm config set registry "${NPM_REGISTRY}" && npm ci --omit=dev --no-audit --no-fund

FROM ${BASE_IMAGE}
ARG NPM_REGISTRY
ARG APT_MIRROR
ARG PLAYWRIGHT_DOWNLOAD_HOST
ARG INSTALL_CHROMIUM=false
ENV NODE_ENV=production \
    TAIYIFLOW_WORKER_CONFIG=/config/worker.yml \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}
RUN groupadd --gid 10001 taiyiflow \
    && useradd --uid 10001 --gid taiyiflow --no-create-home \
       --home-dir /var/lib/taiyiflow/worker --shell /usr/sbin/nologin taiyiflow \
    && mkdir -p /app /config /extensions /var/lib/taiyiflow/worker /var/lib/taiyiflow/state \
       /var/lib/taiyiflow-credentials /opt/pw-browsers \
    && chown -R taiyiflow:taiyiflow /var/lib/taiyiflow /var/lib/taiyiflow-credentials
WORKDIR /app
COPY --from=deps /deps/node_modules ./node_modules
COPY --from=build /src/dist/ ./dist/
COPY package.json ./
# INSTALL_CHROMIUM=true 时多装 playwright-core 和它配套的 Chromium（系统依赖经 apt 安装），运行期不会联网下载。
# playwright-core 版本与 Java SDK 的 Playwright 保持一致。
RUN if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" \
          /etc/apt/sources.list.d/debian.sources \
      && npm install --omit=dev --no-save --no-audit --no-fund --registry="${NPM_REGISTRY}" \
          playwright-core@1.49.0 \
      && node node_modules/playwright-core/cli.js install --with-deps chromium \
      && chown -R taiyiflow:taiyiflow /opt/pw-browsers; \
    fi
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
