# VIEW: one Bun process serves the built app, the API and the WebSocket on one port.
#
#   docker build -t view .
#   docker run -d --name view --restart unless-stopped -p 3001:3001 -v view-data:/data \
#     -e INSTRUCTOR_USERNAME=teacher -e INSTRUCTOR_PASSWORD='at-least-8-chars' view
#
# Uploaded slides and instructor accounts live in /data: always mount a volume there, or they vanish with the container.
# INSTRUCTOR_* only create the first account (while none exist); drop them afterwards. More accounts:
#   docker exec -it view bun run add-account <username>

# --- Build the frontend (dev dependencies: TypeScript, Vite) ---
FROM oven/bun:1 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

# --- Run ---
# Debian, not Alpine: slide pictures are drawn by @napi-rs/canvas, whose musl build is the less-tested one.
FROM oven/bun:1 AS run
# Fonts for PDFs that don't embed theirs (Thai and Latin); without any, those slides render as empty boxes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fontconfig fonts-thai-tlwg fonts-liberation \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f
WORKDIR /app
ENV NODE_ENV=production PORT=3001 DATA_DIR=/data
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY server ./server
COPY --from=build /app/dist ./dist
# The image's built-in non-root user owns the data folder, so a fresh named volume is writable by it.
RUN mkdir -p /data && chown bun:bun /data
USER bun
VOLUME /data
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "const r = await fetch('http://localhost:' + process.env.PORT + '/'); process.exit(r.ok ? 0 : 1)"
CMD ["bun", "server/index.ts"]
