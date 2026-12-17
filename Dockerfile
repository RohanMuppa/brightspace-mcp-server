# Brightspace MCP Server as one container, sized for a 1 vCPU / 1 GB VPS.
# How to run it: docs/docker.md. Why it is built this way: docs/internals/architecture.md#docker-image

# ---- build: compile TypeScript with the dev dependencies ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- runtime: production dependencies, Chromium and a keyring ----
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOME=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    XDG_RUNTIME_DIR=/tmp/runtime \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/runtime/bus \
    D2L_HTTP_HOST=0.0.0.0 \
    D2L_HTTP_PORT=18765 \
    D2L_NO_UPDATE_CHECK=1 \
    D2L_NOTIFY=0 \
    NODE_OPTIONS=--max-old-space-size=384

WORKDIR /app
# Taken from the build stage, not the context, so this stage starts only once
# TypeScript has compiled. Docker would otherwise run the compiler and the
# Chromium install below at the same time.
# Why: on a 1 vCPU / 1 GB Debian VM with no swap (2026-12-17), the two together
# left 33 MB of memory free; one after the other, 74 MB. The compiler alone
# needs about 300 MB, which is why docker/setup.sh offers swap on such servers.
COPY --from=build /app/package.json /app/package-lock.json ./
# Production dependencies only. --ignore-scripts skips the postinstall
# browser download; the next step installs Chromium where the image keeps it.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force

# dbus, gnome-keyring and secret-tool: the Linux secret store the server
# saves the password and session key in. tini: reaps Chromium's processes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends dbus gnome-keyring libsecret-tools tini ca-certificates \
 && node node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /tmp/* /data \
 && mkdir -p /data && chown node:node /data

COPY --from=build /app/build ./build
COPY skills ./skills
COPY scripts/install-browser.cjs ./scripts/install-browser.cjs
COPY README.md LICENSE ./
COPY docker/entrypoint.sh /usr/local/bin/docker-entrypoint
COPY docker/brightspace-mcp-server /usr/local/bin/brightspace-mcp-server
RUN chmod 0755 /usr/local/bin/docker-entrypoint /usr/local/bin/brightspace-mcp-server

USER node
VOLUME /data
EXPOSE 18765
ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint"]
CMD ["http"]
