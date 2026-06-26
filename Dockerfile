# Minimal reproduction for @parcel/watcher EINTR bug
#
# Build & run (from the directory containing this file):
#   docker build -t parcel-watcher-eintr .
#   docker run --rm parcel-watcher-eintr
#
# To reproduce on Apple Silicon exactly as the original bug was observed:
#   docker build --platform linux/amd64 -t parcel-watcher-eintr .
#   docker run --rm parcel-watcher-eintr
#
# Expected output: script runs silently for 30 s, then exits 0 (no bug).
# Actual output:   "❌ WATCHER ERROR (errno=4): EINTR" within a few seconds.

FROM node:20-slim

WORKDIR /app

# Copy package files first for layer caching
COPY package.json ./

# Install @parcel/watcher — this pulls the pre-built native binary for the
# target platform; no compiler needed.
RUN npm install --ignore-scripts=false

# Copy the reproduction script
COPY reproduce.js ./

CMD ["node", "reproduce.js"]