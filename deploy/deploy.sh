#!/usr/bin/env bash
# Deploy Cardfolio to franz2 and (re)expose it on the tailnet.
# Run from the laptop repo root after `npm run build`:
#   ./deploy/deploy.sh
# Result: https://franz2.tailf2d239.ts.net:8458/  (tailnet only)
#   -> systemd --user cardfolio.service -> 127.0.0.1:47740 -> tailscale serve
set -euo pipefail

HOST="${HOST:-franz2}"
REMOTE_DIR="/home/franz/cardfolio"
LOCAL_PORT=47740
HTTPS_PORT=8458
cd "$(dirname "$0")/.."

[ -f dist/index.html ] || { echo "dist/index.html missing - run npm run build first" >&2; exit 1; }

echo "Copying build + server to $HOST:$REMOTE_DIR ..."
ssh "$HOST" "mkdir -p $REMOTE_DIR/dist $REMOTE_DIR/AGENTS.md.dir 2>/dev/null; true"
rsync -az --delete dist/ "$HOST:$REMOTE_DIR/dist/"
rsync -az deploy/server.py deploy/cardfolio.service "$HOST:$REMOTE_DIR/"
# Pretrained vision model + embedding index (gitignored, hosted only here).
if [ -d models ]; then
  echo "Copying embedding model/index ..."
  rsync -az models/ "$HOST:$REMOTE_DIR/dist/models/"
fi

echo "Installing systemd user unit ..."
ssh "$HOST" 'mkdir -p ~/.config/systemd/user && cp ~/cardfolio/cardfolio.service ~/.config/systemd/user/cardfolio.service && systemctl --user daemon-reload && systemctl --user enable --now cardfolio.service && systemctl --user restart cardfolio.service'

echo "Waiting for local HTTP ..."
for _ in $(seq 1 15); do
  if ssh "$HOST" "curl -fsS http://127.0.0.1:$LOCAL_PORT/ >/dev/null 2>&1"; then break; fi
  sleep 1
done
ssh "$HOST" "curl -fsS http://127.0.0.1:$LOCAL_PORT/ >/dev/null && echo 'local OK on 127.0.0.1:$LOCAL_PORT'"

echo "Exposing via tailscale serve on :$HTTPS_PORT ..."
ssh "$HOST" "/home/franz/global/tailscale --socket=\$XDG_RUNTIME_DIR/tailscaled.sock serve --bg --https=$HTTPS_PORT http://127.0.0.1:$LOCAL_PORT"

ssh "$HOST" "/home/franz/global/tailscale --socket=\$XDG_RUNTIME_DIR/tailscaled.sock serve status" | grep -E "https://.*:$HTTPS_PORT" || true
echo "Done: https://franz2.tailf2d239.ts.net:$HTTPS_PORT/"
