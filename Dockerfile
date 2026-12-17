# syntax=docker/dockerfile:1
# Digital worker image. Defaults to mirrors reachable from mainland China; override for other
# networks, for example:
#   docker build --build-arg BASE_IMAGE=node:22-bookworm-slim \
#                --build-arg NPM_REGISTRY=https://registry.npmjs.org/ \
#                --build-arg PIP_INDEX_URL=https://pypi.org/simple .
# The image ships the same runtime as the desktop app: Chromium, git, node 22, python 3, rg, uv.
# Pass --build-arg INSTALL_CHROMIUM=false to leave the browser out.
# Chromium comes from the official CDN: the npmmirror copy lacks chromium-headless-shell
# for the playwright-core build pinned below, which headless mode needs.
ARG BASE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim
ARG NPM_REGISTRY=https://registry.npmmirror.com/
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.playwright.dev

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

# playwright-core has no dependencies of its own, so it is installed in a clean directory:
# adding it to the runtime tree with `npm install --no-save` fails on npm's tree reconciliation.
FROM ${BASE_IMAGE} AS playwright
ARG NPM_REGISTRY
ARG PLAYWRIGHT_DOWNLOAD_HOST
ARG INSTALL_CHROMIUM=true
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}
WORKDIR /pw
RUN if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      npm config set registry "${NPM_REGISTRY}" \
      && npm install --no-audit --no-fund playwright-core@1.49.0 \
      && node node_modules/playwright-core/cli.js install chromium; \
    else mkdir -p /pw/node_modules/playwright-core /opt/pw-browsers; \
    fi

FROM ${BASE_IMAGE}
ARG NPM_REGISTRY
ARG PIP_INDEX_URL
ARG APT_MIRROR
ARG PLAYWRIGHT_DOWNLOAD_HOST
ARG INSTALL_CHROMIUM=true
ENV NODE_ENV=production \
    TAIYIFLOW_WORKER_CONFIG=/config/worker.yml \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}
# Same runtime as the desktop app. Debian's pip refuses to touch system packages; the env var
# lifts that for this single install and is unknown (therefore ignored) by older pip versions.
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" \
        /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        git python3 python3-pip ripgrep libstdc++6 libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install --no-cache-dir --disable-pip-version-check \
        -i "${PIP_INDEX_URL}" uv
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
COPY --from=playwright /pw/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=playwright /opt/pw-browsers /opt/pw-browsers
# INSTALL_CHROMIUM=true（默认）时上面两个目录装的是 playwright-core 和它配套的 Chromium，运行期不会联网下载；
# 设为 false 时两个目录为空。playwright-core 版本与 Java SDK 的 Playwright 保持一致。
# The browser's system libraries belong to this image, so they are installed here rather than
# in the `playwright` stage; install-deps reuses the apt mirror selected above.
RUN if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      node node_modules/playwright-core/cli.js install-deps chromium \
      && rm -rf /var/lib/apt/lists/*; \
    fi \
    && chown -R taiyiflow:taiyiflow /opt/pw-browsers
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
