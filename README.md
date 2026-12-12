# Cardfolio

Scan Pokémon cards with your phone, keep a collection, and see what it is worth.

Cardfolio reads a card's name and collector number from a photo, matches it against the
[Pokémon TCG API](https://pokemontcg.io), and stores the priced card in your browser. No account, no
server: your collection lives in local storage and can be exported as JSON.

![Cardfolio collection view](docs/screenshot-collection.png)

## Features

- **Scan with the camera** — frame the card, capture, and Cardfolio reads it with Tesseract OCR
  running fully in the browser. Nothing is uploaded.
- **Confirm the printing** — one name can exist in 80 sets. The collector number is used to surface
  the right printing first; the name is editable before searching.
- **Prices in EUR and USD** — Cardmarket trend price and TCGplayer market price per card, with a
  collection total in both currencies.
- **Condition, finish and quantity** — track Near Mint through Damaged, the finish (Normal,
  Holofoil, Reverse Holofoil, 1st Edition… — USD prices follow the finish, since TCGplayer prices
  them separately), and the number of copies.
- **Refresh prices** — re-prices the whole collection in batched API calls.
- **Export / import** — a plain JSON backup you own.
- **Installable** — a web app manifest means "Add to home screen" gives it an app icon.

## Getting started

```bash
npm install
npm run dev        # http://localhost:5173
```

Camera access needs a secure context: `localhost` is fine, other hosts need HTTPS.

```bash
npm test           # unit tests (parsing, matching, prices, store)
npm run build      # type-check + production build into dist/
npm run preview    # serve the build
```

## How scanning works

1. The live camera feed is cropped to the card-shaped guide (or an uploaded photo is centre-cropped
   to the card aspect ratio).
2. Tesseract.js OCRs the crop. Line bounding boxes are used to pick the tallest text near the top of
   the card as the name, and a `number/total` regex finds the collector number.
3. The name is searched on `pokemontcg.io` (`name:"charizard"`, widening to wildcards), the number
   boosts the matching printing, and Fuse.js ranks the candidates.
4. You confirm one row and it is added with quantity and condition.

5. **Continuous identification (auto-scan is on by default)** — you don't need the whole card in
   frame at once, and you don't need to tap anything. Every settled frame adds whatever it can see
   (name, set logo, HP, illustrator, attacks, collector number — even partial digits) to an evidence
   pool. Cards are fetched once, then eliminated frame by frame: wrong set, wrong HP, wrong number
   and the printing is out. The live chip narrates progress ("Archeops · 3 possibilities left") and
   the scan locks in by itself once one printing is certain. Pan across the card and it fills in
   the missing facts. Voting across frames means one misread never sinks the identification.
   The artwork window is also matched visually — perceptual hash + colour histogram of the photo
   against each candidate's printed art — which separates alternate arts of the same card that
   text alone cannot. (A pretrained-embedding index, e.g. MobileCLIP nearest-neighbour over
   precomputed card embeddings, is the heavier, more accurate version of the same idea.)

OCR is the fragile part: glare, shadows and tilting are the usual reasons a scan misses. The name is
always editable and the full database search is one tap away, so a failed scan costs a second.

## Deploying

The included workflow builds and publishes to GitHub Pages on every push to `main`:

1. Create a repository and push this folder.
2. Repository → Settings → Pages → Source: **GitHub Actions**.
3. Push to `main`. The site lands at `https://<user>.github.io/<repo>/`.

`vite.config.ts` uses a relative base, so it also works from a subpath or any static host
(Netlify, Cloudflare Pages, an S3 bucket).

### franz2 (home server, over Tailscale)

The primary way to use Cardfolio on a phone:

```bash
npm run build
./deploy/deploy.sh    # rsyncs dist/ to franz2, (re)installs the systemd user unit, sets tailscale serve
```

This serves the static build from `127.0.0.1:47740` on franz2 (`cardfolio.service`, a small Python
server in `deploy/server.py` with SPA fallback) and exposes it tailnet-only at
**https://franz2.tailf2d239.ts.net:8458/**. Open that on your phone (Tailscale app signed in) and use
"Add to home screen" to install it as an app. The HTTPS origin also unlocks the camera. Your
collection still lives in the phone browser's local storage.

## Data and privacy

- The collection is stored under the `cardfolio.collection.v1` key in `localStorage` of the browser
  you scan with. It does not sync between devices — use **Export JSON** in Settings to move or back
  it up.
- Card names and numbers are sent to `api.pokemontcg.io` to look up cards and prices, and card images
  load from `images.pokemontcg.io`.
- No API key is required (1,000 requests/day). A free key from
  [dev.pokemontcg.io](https://dev.pokemontcg.io) raises the limit to 20,000; paste it in Settings and
  it is kept in local storage only.

## Limitations

- Prices are market averages, not appraisals. Condition adjustments are rough multipliers, and
  graded slabs are not priced.
- The collector number is the main disambiguator; cards from sets with identical names and numbers
  (e.g. reprints with alternate art) are chosen by eye from the candidate list.
- First scan downloads the OCR engine (~10 MB) and language data, so it needs a network connection
  and takes a few seconds.
- `localStorage` is per browser and can be cleared by "clear site data". Export if it matters.

## Tech

React 19 + TypeScript + Vite. Tesseract.js (OCR), Fuse.js (fuzzy matching). Hand-written CSS with a
small token system — see [DESIGN.md](DESIGN.md). No backend.

## Credits

Card data and prices: [pokemontcg.io](https://pokemontcg.io) and its TCGplayer/Cardmarket sources.
Pokémon and all card imagery are trademarks of Nintendo, Creatures Inc. and The Pokémon Company.
This is an unofficial personal project.

## License

MIT — see [LICENSE](LICENSE).
