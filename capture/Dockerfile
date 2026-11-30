# Capture host: ADB link to every headset, screen capture (scrcpy server + Go publisher), and the
# dock re-arm loop (dock_rearm.py) that turns Wi-Fi ADB back on when a headset is plugged in,
# and setup_headsets.py for first-time headset setup (deploy/headsets.sh).
# Build from the repo root:
#   docker build -f capture/Dockerfile -t vrfleet-capture .

FROM golang:1.27-bookworm AS publisher
WORKDIR /src
COPY capture/publisher/go.mod capture/publisher/go.sum ./
RUN go mod download
COPY capture/publisher/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/publisher .

FROM debian:bookworm-slim AS scrcpy
ARG SCRCPY_VERSION=4.1
# Pin the download: set SCRCPY_SHA256 to the release's published checksum when bumping the version.
ARG SCRCPY_SHA256=
ADD https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION} /out/scrcpy-server-v${SCRCPY_VERSION}
RUN if [ -n "$SCRCPY_SHA256" ]; then echo "$SCRCPY_SHA256  /out/scrcpy-server-v${SCRCPY_VERSION}" | sha256sum -c -; fi

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends adb python3 tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app/capture
COPY capture/package.json capture/package-lock.json ./
RUN npm ci && npm cache clean --force
COPY capture/src ./src
COPY capture/tsconfig.json ./
COPY dock_rearm.py /app/dock_rearm.py
# Headset setup over USB on the lab box (deploy/headsets.sh), with this container's ADB key.
COPY setup_headsets.py /app/setup_headsets.py
COPY capture/docker-entrypoint.sh /usr/local/bin/vrfleet-capture
COPY --from=publisher /out/publisher /app/tools/publisher
COPY --from=scrcpy /out/ /app/tools/scrcpy/
ARG SCRCPY_VERSION=4.1
ENV NODE_ENV=production \
    PUBLISHER=/app/tools/publisher \
    SCRCPY_VERSION=${SCRCPY_VERSION} \
    SCRCPY_SERVER=/app/tools/scrcpy/scrcpy-server-v${SCRCPY_VERSION} \
    CAPTURE_HOST=127.0.0.1 \
    CAPTURE_PORT=8090
# Runs as root: the ADB server needs the USB devices for re-arming.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/vrfleet-capture"]
