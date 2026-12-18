# VIEW environment: an empty Ubuntu 24.04 box with everything the app needs, and no app code in it.
# Build it from a folder holding just this file; the code is cloned into /app afterwards, inside the container.
# (ubuntu:24.04 is the only base image allowed. Bun is installed into it below.)
#
# 1. Build and start the empty environment. The two volumes keep the code and the data across restarts:
#      docker build -t view .
#      docker run -d --name view --restart unless-stopped -p 3001:3001 \
#        -v view-app:/app -v view-data:/data \
#        -e INSTRUCTOR_USERNAME=teacher -e INSTRUCTOR_PASSWORD='at-least-8-chars' view
#    With no app in /app yet the container just idles, waiting for you.
#
# 2. Get in, clone the code into the empty /app, install and build it:
#      docker exec -it view bash
#      git clone -b claude/clever-fermat-4npbx9 https://github.com/saranyu9569/screen-cast.git /app
#      cd /app && bun install --frozen-lockfile && bun run build
#
# 3. Leave the container and restart it: it finds the built app in /app and starts it.
#      docker restart view
#
# Updating later: docker exec -it view bash, then `cd /app && git pull && bun install --frozen-lockfile &&
# bun run build`, leave, and `docker restart view`.
# INSTRUCTOR_* only create the first account (while none exist); drop them afterwards. More accounts:
#      docker exec -it view bash -c 'cd /app && bun run add-account <username>'
#
# There is no SSH server in this image. Reach it through `docker exec` on the host.

FROM ubuntu:24.04

# git: to clone the code. curl, unzip, ca-certificates: to fetch Bun and the npm packages.
# Fonts: for PDFs that don't embed theirs (Thai and Latin); without any, those slides render as empty boxes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git unzip fontconfig fonts-thai-tlwg fonts-liberation \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f

# Bun: the pinned release, checked against its published checksum. Keep BUN_VERSION on the Bun that made bun.lock.
# The x64 build needs a CPU with AVX2 (any recent server).
ARG BUN_VERSION=1.4.5
RUN set -eu; \
    case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=aarch64 ;; *) echo "unsupported CPU" >&2; exit 1 ;; esac; \
    base="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"; \
    cd "$(mktemp -d)"; \
    curl -fsSLO "$base/bun-linux-$arch.zip"; \
    curl -fsSLO "$base/SHASUMS256.txt"; \
    grep " bun-linux-$arch.zip\$" SHASUMS256.txt | sha256sum -c -; \
    unzip -q "bun-linux-$arch.zip"; \
    install -m 0755 "bun-linux-$arch/bun" /usr/local/bin/bun

ENV NODE_ENV=production PORT=3001 DATA_DIR=/data
# Ubuntu's built-in non-root user (uid 1000) owns both folders, so fresh named volumes are writable by it.
RUN mkdir -p /app /data && chown ubuntu:ubuntu /app /data
USER ubuntu
WORKDIR /app
EXPOSE 3001

# Idle until the code is cloned and built, then run the server.
CMD ["bash", "-c", "if [ -f server/index.ts ] && [ -f dist/index.html ]; then exec bun server/index.ts; fi; echo 'No built app in /app yet. Clone and build it, then restart this container.'; exec sleep infinity"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD test ! -f /app/dist/index.html || bun -e "const r = await fetch('http://localhost:' + process.env.PORT + '/'); process.exit(r.ok ? 0 : 1)"
