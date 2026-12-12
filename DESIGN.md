# Cardfolio design

## Direction

A quiet, dark cabinet for a paper collection. The cards are the only loud thing on screen; the
interface stays out of their way. Warm ivory ink on near-black, one hot red for actions (the same
red as a scan laser), gold reserved exclusively for money, and a serif for the numbers that matter
so the collection reads like a catalogue rather than a dashboard.

Avoid: rounded-everything, drop-shadow stacks, blue SaaS gradients, badge soup. If a border or a
shadow is not doing structural work, remove it.

## Tokens

```yaml
color:
  bg:        "#0b0b0d"   # page, with two faint radial washes (red top, gold top-right)
  bg-2:      "#0f0f13"   # sheet surface
  panel:     "#121217"   # cards, inputs, toolbars
  panel-2:   "#17171d"   # hover / nested
  panel-3:   "#1d1d25"   # active segment, input wells
  line:      "rgba(244,241,234,0.08)"
  line-2:    "rgba(244,241,234,0.16)"
  ink:       "#f4f1ea"
  ink-2:     "#a7a39c"
  ink-3:     "#726e68"
  accent:    "#ff4b2b"   # primary actions, scan line, focus
  gold:      "#e6c169"   # money only
  danger:    "#ff6b6b"
type:
  display:   "Instrument Serif"  # brand, hero value, sheet/panel titles
  ui:        "Inter"
  mono:      "ui-monospace"      # API key, raw OCR
  micro:     10.5px / 600 / 0.14em tracking / uppercase  # labels
  body:      15px / 1.5
  hero:      clamp(52px, 8vw, 82px) / 0.92 line-height / tabular
radius:
  lg: 18px   # panels, modals, viewport
  md: 12px   # inputs, candidate rows, price block
  sm: 8px    # card art
space:
  page: clamp(16px, 4vw, 32px)
  section: 34px
  grid: 28px 18px
motion:
  ease: cubic-bezier(0.22, 0.61, 0.36, 1)
  fast: 140ms  # hover, focus
  move: 180ms  # tile lift, sheet slide
```

## Type rules

- Money: `--gold`, tabular figures, always two decimals.
- The hero total is serif at ~80px; cents drop to `--ink-3` at 0.5em. Nothing else on the page is
  that large.
- Section labels are `micro` (uppercase, letterspaced). Never uppercase a sentence.
- Card names are 13.5px/600, one line, ellipsis. Sets are 11.5px `--ink-3`.

## Layout

- Max content width 1180px, single column, sticky top bar at 68px (60px on mobile).
- Collection: summary → toolbar → grid of `minmax(158px, 1fr)` tiles, 3:4 art.
- Scan: two columns (1.35fr viewport / 0.85fr panel), stacked under 940px. The viewport keeps a
  card-shaped guide with a dashed edge and a 46% black surround.
- Detail is a right sheet (440px) that becomes a bottom sheet under 720px.
- Empty state is a dashed panel with one primary action; it is never a blank page.

## Components

| Piece | Rules |
| --- | --- |
| Button | 42px tall, 11px radius; primary = accent fill; ghost = 16% line; quiet = text only. Small 34px, extra-small 28px. |
| Tabs | pill container, active = `panel-3` + inset hairline |
| Candidate row | 46px thumb, name / set · number / reason, price + Add right-aligned |
| Tile | art lifts 4px on hover; quantity and condition are small dark chips on the art |
| Toast | ivory pill, dark text, bottom centre, 2.8s |
| Input | `panel` background, 1px line, focus only changes the border |

## States to keep honest

Empty collection, empty search, no price ("No price", counted in `unpriced`), camera denied, OCR
found nothing, rate limit (429), one-card collection, 300-card collection, long card names, mobile
390px. Check these whenever the UI changes.
