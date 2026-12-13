#!/usr/bin/env bash
# Build + deploy Cardfolio on franz2 itself (the build/deploy host).
# Run from anywhere:  ~/cardfolio-src/deploy/deploy-local.sh [--no-build]
# Result: https://franz2.tailf2d239.ts.net:8458/  (tailnet only)
#   -> systemd --user cardfolio.service -> 127.0.0.1:47740 -> tailscale serve
# deploy.sh (over ssh from another machine) still works the same way.
set -euo pipefail

REMOTE_DIR="$HOME/cardfolio"
LOCAL_PORT=47740
HTTPS_PORT=8458
TS="$HOME/global/tailscale --socket=$XDG_RUNTIME_DIR/tailscaled.sock"
cd "$(dirname "$0")/.."

if [ "${1:-}" != "--no-build" ]; then
  echo "Testing + building ..."
  npx vitest run --reporter=dot
  npm run build
fi
[ -f dist/index.html ] || { echo "dist/index.html missing - build failed?" >&2; exit 1; }

echo "Installing build + server into $REMOTE_DIR ..."
mkdir -p "$REMOTE_DIR/dist"
# models/ lives inside dist/ on the server but is not part of the build:
# keep it out of --delete and sync it separately below.
rsync -a --delete --exclude /models/ dist/ "$REMOTE_DIR/dist/"
rsync -a deploy/server.py deploy/cardfolio.service "$REMOTE_DIR/"
if [ -d models ]; then
  echo "Syncing embedding model/index ..."
  rsync -a models/ "$REMOTE_DIR/dist/models/"
fi

echo "Restarting cardfolio.service ..."
mkdir -p ~/.config/systemd/user
cp "$REMOTE_DIR/cardfolio.service" ~/.config/systemd/user/cardfolio.service
systemctl --user daemon-reload
systemctl --user enable --now cardfolio.service >/dev/null
systemctl --user restart cardfolio.service

for _ in $(seq 1 15); do
  curl -fsS "http://127.0.0.1:$LOCAL_PORT/" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://127.0.0.1:$LOCAL_PORT/" >/dev/null && echo "local OK on 127.0.0.1:$LOCAL_PORT"

$TS serve --bg --https=$HTTPS_PORT "http://127.0.0.1:$LOCAL_PORT" >/dev/null
echo "Done: https://franz2.tailf2d239.ts.net:$HTTPS_PORT/"
