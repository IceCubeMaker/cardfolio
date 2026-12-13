import { adjustedSeries, money } from "../lib/format";
import type { Currency, ValueSnapshot } from "../types";

const W = 340;
const H = 118;
const L = 54;
const R = 10;
const T = 10;
const B = 20;

/**
 * Collection value over time with buys/sells removed (see adjustedSeries):
 * the line starts at the first snapshot's total and only moves when prices
 * of cards already held move. Hand-rolled SVG — no chart dependency.
 */
export function ValueChart({
  snapshots,
  currency,
}: {
  snapshots: ValueSnapshot[];
  currency: Currency;
}) {
  const points = adjustedSeries(snapshots, currency);
  if (points.length === 0) return null;

  const first = points[0];
  const last = points[points.length - 1];
  const delta = last.value - first.value;
  const pct = first.value > 0 ? (delta / first.value) * 100 : null;
  const up = delta >= 0;
  const single = points.length < 2;
  const allZero = points.every((p) => p.value === 0);

  const fmtDate = (iso: string) =>
    new Date(iso).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "2-digit",
    });
  const compact = (v: number) =>
    new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(v);

  const head = (
    <div className="vc-head">
      <p className="micro">Value over time</p>
      {!single && pct != null && !allZero ? (
        <span className={`vc-change ${up ? "up" : "down"}`}>
          {up ? "▲" : "▼"} {money(Math.abs(delta), currency)} ({up ? "+" : "−"}
          {Math.abs(pct).toFixed(1)}%)
        </span>
      ) : null}
    </div>
  );

  if (single || allZero) {
    return (
      <div className={`value-chart ${up ? "up" : "down"}`}>
        {head}
        <p className="vc-note">
          {allZero && !single
            ? "No priced cards yet — the line appears once prices land."
            : `History starts ${fmtDate(first.at)} at ${money(
                first.value,
                currency,
              )}. The line builds up as prices refresh (about twice a day), and buying cards won't move it.`}
        </p>
      </div>
    );
  }

  const values = points.map((p) => p.value);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max - min < 1) {
    min -= 1;
    max += 1;
  }
  const padY = (max - min) * 0.12;
  min -= padY;
  max += padY;

  const iw = W - L - R;
  const ih = H - T - B;
  const t0 = Date.parse(first.at);
  const span = Math.max(1, Date.parse(last.at) - t0);
  const x = (at: string) => L + ((Date.parse(at) - t0) / span) * iw;
  const y = (v: number) => T + ih - ((v - min) / (max - min)) * ih;

  const line = points
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`,
    )
    .join(" ");
  const area = `${line} L${x(last.at).toFixed(1)},${(T + ih).toFixed(1)} L${x(
    first.at,
  ).toFixed(1)},${(T + ih).toFixed(1)} Z`;
  const ticks = [min + padY, (min + max) / 2, max - padY];

  return (
    <div className={`value-chart ${up ? "up" : "down"}`}>
      {head}
      <svg
        className="vc-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Collection value adjusted for buys and sells: ${money(
          first.value,
          currency,
        )} on ${fmtDate(first.at)}, ${money(last.value, currency)} now${
          pct != null ? `, ${up ? "+" : "−"}${Math.abs(pct).toFixed(1)}%` : ""
        }`}
      >
        <defs>
          <linearGradient id="vc-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="vc-stop-a" />
            <stop offset="100%" className="vc-stop-b" />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="vc-grid" />
            <text x={L - 6} y={y(t) + 3} textAnchor="end" className="vc-axis">
              {compact(t)}
            </text>
          </g>
        ))}
        <path d={area} fill="url(#vc-fill)" />
        <path d={line} className="vc-line" />
        <circle
          cx={x(last.at)}
          cy={y(last.value)}
          r={3.5}
          className="vc-dot"
        />
        <text x={L} y={H - 4} className="vc-axis">
          {fmtDate(first.at)}
        </text>
        <text x={W - R} y={H - 4} textAnchor="end" className="vc-axis">
          {fmtDate(last.at)}
        </text>
      </svg>
      <p className="vc-note">
        Excludes buys and sells — only price changes to cards you held move
        this line.
      </p>
    </div>
  );
}
