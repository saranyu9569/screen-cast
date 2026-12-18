# VIEW: one Bun process serves the built app, the API and the WebSocket on one port.
# Every stage starts from ubuntu:24.04 (the only base image allowed); Bun is installed into it below.
#
#   docker build -t view .
#   docker run -d --name view --restart unless-stopped -p 3001:3001 -v view-data:/data \
#     -e INSTRUCTOR_USERNAME=teacher -e INSTRUCTOR_PASSWORD='at-least-8-chars' view
#
# Uploaded slides and instructor accounts live in /data: always mount a volume there, or they vanish with the container.
# INSTRUCTOR_* only create the first account (while none exist); drop them afterwards. More accounts:
#   docker exec -it view bun run add-account <username>

# --- Bun: download the pinned release and check it against the published checksum ---
# Keep BUN_VERSION on the Bun that made bun.lock. The x64 build needs a CPU with AVX2 (any recent server).
FROM ubuntu:24.04 AS bun
ARG BUN_VERSION=1.4.5
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=aarch64 ;; *) echo "unsupported CPU" >&2; exit 1 ;; esac; \
    base="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"; \
    curl -fsSLO "$base/bun-linux-$arch.zip"; \
    curl -fsSLO "$base/SHASUMS256.txt"; \
    grep " bun-linux-$arch.zip\$" SHASUMS256.txt | sha256sum -c -; \
    unzip -q "bun-linux-$arch.zip"; \
    install -m 0755 "bun-linux-$arch/bun" /usr/local/bin/bun

# --- Production dependencies only (what the server needs at run time) ---
FROM ubuntu:24.04 AS deps
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# --- Build the frontend (adds the dev dependencies: TypeScript, Vite) ---
FROM deps AS build
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

# --- Run ---
FROM ubuntu:24.04 AS run
# Fonts for PDFs that don't embed theirs (Thai and Latin); without any, those slides render as empty boxes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fontconfig fonts-thai-tlwg fonts-liberation \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
ENV NODE_ENV=production PORT=3001 DATA_DIR=/data
COPY package.json bun.lock ./
COPY --from=deps /app/node_modules ./node_modules
COPY server ./server
COPY --from=build /app/dist ./dist
# Ubuntu's built-in non-root user (uid 1000) owns the data folder, so a fresh named volume is writable by it.
RUN mkdir -p /data && chown ubuntu:ubuntu /data
USER ubuntu
VOLUME /data
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "const r = await fetch('http://localhost:' + process.env.PORT + '/'); process.exit(r.ok ? 0 : 1)"
CMD ["bun", "server/index.ts"]
