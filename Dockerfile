# ---- Stage 1: Install dependencies ----
FROM ubuntu:24.04 AS deps
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      curl ca-certificates gnupg \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- Stage 2: Compile to V8 bytecode ----
FROM deps AS compiler
# Customer delivery images must NOT ship the tunnel subsystem. Set to "true"
# only when building internal supplier test images.
ARG WITH_TUNNEL=false
RUN npm ci
RUN npm install -g bytenode
COPY src/ src/
COPY scripts/ scripts/
COPY public/ public/

# Strip tunnel subsystem from the build unless explicitly opted in. This
# removes source, CLI, and UI artifacts before the bytecode compile step so
# nothing tunnel-related survives in the final image.
RUN if [ "$WITH_TUNNEL" != "true" ]; then \
      echo "[build] stripping tunnel subsystem (WITH_TUNNEL=$WITH_TUNNEL)"; \
      rm -f src/services/tunnel-service.js \
            src/services/tunnel-server.js \
            src/services/socks5-server.js \
            scripts/tunnel-client.js \
            scripts/verify-no-tunnel.sh \
            public/tunnel-setup.html; \
      node -e "const fs = require('fs'); for (const file of ['src/app.js', 'src/server.js', 'public/app.js']) { let text = fs.readFileSync(file, 'utf8'); for (const route of ['ws', 'pac', 'setup', 'install.sh', 'client.js']) { text = text.replaceAll('/tunnel/' + route, '/__disabled_tunnel/' + route); } text = text.replaceAll('at /tunnel/ws', 'at /__disabled_tunnel/ws'); text = text.replaceAll('path: \'/tunnel/ws\'', 'path: \'/__disabled_tunnel/ws\''); fs.writeFileSync(file, text); }"; \
    else \
      echo "[build] keeping tunnel subsystem (WITH_TUNNEL=true) — internal build only"; \
    fi

# Compile all .js files under src/ and scripts/ to .jsc bytecode
RUN find src -name '*.js' -exec sh -c 'bytenode -c "$1" && rm "$1"' _ {} \; \
 && find scripts -name '*.js' -exec sh -c 'bytenode -c "$1" && rm "$1"' _ {} \;

# Generate loader stubs: each .js re-exports the sibling .jsc via bytenode
RUN find src -name '*.jsc' -exec sh -c ' \
      stub="${1%.jsc}.js"; \
      base="$(basename "$1")"; \
      echo "\"use strict\"; require(\"bytenode\"); module.exports = require(\"./$base\");" > "$stub" \
    ' _ {} \; \
 && find scripts -name '*.jsc' -exec sh -c ' \
      stub="${1%.jsc}.js"; \
      base="$(basename "$1")"; \
      echo "\"use strict\"; require(\"bytenode\"); module.exports = require(\"./$base\");" > "$stub" \
    ' _ {} \;

# ---- Stage 3: Final production image ----
FROM ubuntu:24.04 AS production
LABEL maintainer="search-boss-enterprise"
ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /app

# Browser profiles:
# - server-amd64-prod: Ubuntu 24.04 + Google Chrome stable, matching the new
#   Ubuntu server baseline. Build only on amd64 because bytenode output is
#   architecture-bound and Chrome's Linux apt package is amd64-only.
# - local-arm-dev: no browser in the container; use host Chrome via CDP
#   (BOSS_CDP_ENDPOINT=http://host.docker.internal:9222, CHROME_AUTO_START=false).
ARG BROWSER_PROFILE=server-amd64-prod
ARG GOOGLE_CHROME_VERSION=147.0.7727.116-1
ARG CHROME_AUTO_START_DEFAULT=true
ARG BOSS_CDP_ENDPOINT_DEFAULT=http://127.0.0.1:9222
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      curl ca-certificates gnupg wget \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && if [ "$BROWSER_PROFILE" = "server-amd64-prod" ]; then \
      if [ "$(dpkg --print-architecture)" != "amd64" ]; then \
        echo "server-amd64-prod requires an amd64 build host/image"; \
        exit 1; \
      fi; \
      apt-get install -y --no-install-recommends \
        xvfb \
        fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-cjk \
        libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
        libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libgbm1 \
        libpango-1.0-0 libcairo2 libasound2t64 libxshmfence1; \
      install -d -m 0755 /etc/apt/keyrings; \
      wget -q -O - https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg; \
      echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list; \
      apt-get update; \
      apt-get install -y --no-install-recommends google-chrome-stable=${GOOGLE_CHROME_VERSION}; \
    elif [ "$BROWSER_PROFILE" = "local-arm-dev" ]; then \
      echo "[build] local-arm-dev: no browser installed; use host CDP browser"; \
    else \
      echo "Unsupported BROWSER_PROFILE=$BROWSER_PROFILE (expected server-amd64-prod or local-arm-dev)"; \
      exit 1; \
    fi \
 && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY --from=compiler /app/src ./src
COPY --from=compiler /app/scripts ./scripts
COPY --from=compiler /app/public ./public
COPY package.json ./

# Install bytenode in production for .jsc loading
RUN npm install bytenode --no-save

RUN mkdir -p resumes tmp /app/.chrome-profile /app/.chrome-downloads

ENV NODE_ENV=production
ENV PORT=3000
ENV BROWSER_PROFILE=${BROWSER_PROFILE}
ENV GOOGLE_CHROME_VERSION=${GOOGLE_CHROME_VERSION}
ENV CHROME_AUTO_START=${CHROME_AUTO_START_DEFAULT}
ENV BOSS_CDP_ENDPOINT=${BOSS_CDP_ENDPOINT_DEFAULT}
ENV CHROME_USER_DATA_DIR=/app/.chrome-profile
ENV CHROME_DOWNLOAD_DIR=/app/.chrome-downloads

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
