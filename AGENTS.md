# Cardfolio — agent notes

Pokémon card collection PWA with a camera scanner (React + Vite + TypeScript,
onnxruntime-web MobileCLIP embeddings + tesseract.js OCR, card data from
api.pokemontcg.io proxied by `deploy/server.py`).

## Where things live (since 2026-12-13: franz2 is the build/deploy host)

- **Source of truth:** `~/cardfolio-src` on franz2, a clone of
  `github.com/IceCubeMaker/cardfolio`. Push with the repo's own deploy key
  (ssh host alias `github-cardfolio` in `~/.ssh/config`), already set as `origin`.
- **Served copy:** `~/cardfolio` (`dist/`, `server.py`, `api-cache/`,
  `debug-frames/`) — generated, never edit by hand.
- **Models:** `models/` (vision_model.onnx, index.bin, index-meta.json) is
  gitignored and lives only here; deploy copies it to `~/cardfolio/dist/models/`.
  After rebuilding the index, bump `INDEX_VERSION` in `src/lib/embed.ts`
  (the server serves `/models/` as immutable for a year).
- The laptop's `~/Projects/cardfolio` is just another clone now: pull before
  working there, or don't work there.

## Workflow

```sh
cd ~/cardfolio-src
npx vitest run && npx tsc --noEmit   # tests + types
./deploy/deploy-local.sh             # test, build, install, restart, tailscale serve
git push                             # origin = github-cardfolio:IceCubeMaker/cardfolio.git
```

`deploy/deploy.sh` is the older over-ssh variant (from another machine).

## Service

`cardfolio.service` (systemd --user) → `python3 ~/cardfolio/server.py 47740`,
127.0.0.1 only, tailnet-only `tailscale serve` route `:8458` →
https://franz2.tailf2d239.ts.net:8458/. Logs: `journalctl --user -u cardfolio`.

## Scanner tuning data

Diagnostics → "Save frames to the server for tuning" uploads each attempt
(raw guide crop, located card, diag line) to `~/cardfolio/debug-frames/`
(newest 300). Use them to tune `src/lib/rectfind.ts` (card finder) and the
artwork fast-accept thresholds in `src/components/Scan.tsx`.
