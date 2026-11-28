#!/bin/sh
# Make sure the data folder (often a bind mount owned by root) is writable,
# then run the server as the unprivileged "node" user.
set -e
mkdir -p "${DATA_DIR:-/data}"
if [ "$(id -u)" = "0" ]; then
  chown -R node:node "${DATA_DIR:-/data}" 2>/dev/null || true
  exec su-exec node "$@"
fi
exec "$@"
