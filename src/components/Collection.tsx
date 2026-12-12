import type { Currency, OwnedCard } from "../types";
import {
  displayNumber,
  effectiveFinish,
  finishShortLabel,
  money,
  plural,
  priceOf,
  relativeTime,
  splitMoney,
} from "../lib/format";
import { Icon, LazyImage, Spinner } from "./ui";

export function EmptyCollection({
  onScan,
  onManual,
}: {
  onScan: () => void;
  onManual: () => void;
}) {
  return (
    <section className="empty">
      <div className="empty-art" aria-hidden>
        <svg viewBox="0 0 120 96" width="132" height="106">
          <rect
            x="18"
            y="12"
            width="56"
            height="78"
            rx="6"
            fill="#15151b"
            stroke="#2a2a33"
            transform="rotate(-9 46 51)"
          />
          <rect
            x="34"
            y="10"
            width="56"
            height="78"
            rx="6"
            fill="#1c1c24"
            stroke="#3a3a45"
            transform="rotate(4 62 49)"
          />
          <rect
            x="44"
            y="24"
            width="36"
            height="3"
            rx="1.5"
            fill="#ff4b2b"
            opacity=".85"
            transform="rotate(4 62 49)"
          />
          <rect
            x="48"
            y="72"
            width="26"
            height="3"
            rx="1.5"
            fill="#4a4a55"
            transform="rotate(4 62 49)"
          />
        </svg>
      </div>
      <h2>Your binder is empty</h2>
      <p className="empty-copy">
        Point your camera at a card and Cardfolio reads the name and number,
        finds it in the card database, and prices it — all stored on this
        device.
      </p>
      <div className="row center">
        <button className="btn primary" onClick={onScan}>
          <Icon name="camera" /> Scan a card
        </button>
        <button className="btn ghost" onClick={onManual}>
          <Icon name="search" /> Search manually
        </button>
      </div>
      <p className="empty-foot">
        No account, no upload. Your collection never leaves the browser.
      </p>
    </section>
  );
}

export function Summary({
  items,
  currency,
  pricesUpdatedAt,
  refreshing,
  onRefresh,
}: {
  items: OwnedCard[];
  currency: Currency;
  pricesUpdatedAt: string | null;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  let valueEur = 0;
  let valueUsd = 0;
  let cards = 0;
  let unpriced = 0;
  const sets = new Set<string>();
  for (const item of items) {
    cards += item.quantity;
    if (item.card.setId) sets.add(item.card.setId);
    const usd = priceOf(item.card, "USD", item.finish);
    if (item.card.price.eur != null)
      valueEur += item.card.price.eur * item.quantity;
    if (usd != null) valueUsd += usd * item.quantity;
    if (item.card.price.eur == null && usd == null) unpriced += item.quantity;
  }

  const primary = currency === "EUR" ? valueEur : valueUsd;
  const secondary = currency === "EUR" ? valueUsd : valueEur;
  const secondaryCurrency: Currency = currency === "EUR" ? "USD" : "EUR";
  const { main, cents } = splitMoney(primary, currency);

  return (
    <section className="summary">
      <div className="summary-main">
        <p className="micro">Collection value</p>
        <h1 className="value">
          <span className="value-main">{main}</span>
          <span className="value-cents">{cents}</span>
        </h1>
        <p className="summary-sub">
          {plural(cards, "card")} <span className="dot">·</span>{" "}
          {plural(items.length, "entry", "entries")}{" "}
          <span className="dot">·</span> {plural(sets.size, "set")}
          {unpriced > 0 ? (
            <>
              {" "}
              <span className="dot">·</span>{" "}
              <span className="warn">{unpriced} without price</span>
            </>
          ) : null}
        </p>
      </div>
      <div className="summary-side">
        <div className="side-stat">
          <span className="micro">{secondaryCurrency}</span>
          <span className="side-value">
            {money(secondary, secondaryCurrency)}
          </span>
        </div>
        <div className="side-stat">
          <span className="micro">Prices updated</span>
          <span className="side-value subtle">
            {relativeTime(pricesUpdatedAt)}
          </span>
        </div>
        <button
          className="btn ghost sm"
          onClick={onRefresh}
          disabled={refreshing || items.length === 0}
        >
          {refreshing ? (
            <Spinner size={14} />
          ) : (
            <Icon name="refresh" size={15} />
          )}
          {refreshing ? "Refreshing" : "Refresh prices"}
        </button>
      </div>
    </section>
  );
}

export function CardTile({
  item,
  currency,
  onOpen,
}: {
  item: OwnedCard;
  currency: Currency;
  onOpen: () => void;
}) {
  const price = priceOf(item.card, currency, item.finish);
  const finish = effectiveFinish(item);
  const showFinish =
    finish != null &&
    finish !== "normal" &&
    (item.card.finishes?.length ?? 0) > 1;
  return (
    <button
      className="tile"
      onClick={onOpen}
      aria-label={`${item.card.name}, ${item.card.setName}`}
    >
      <span className="tile-art">
        <LazyImage src={item.card.imageSmall} alt="" />
        {item.quantity > 1 ? (
          <span className="tile-qty">×{item.quantity}</span>
        ) : null}
        {item.condition !== "NM" ? (
          <span className="tile-cond">{item.condition}</span>
        ) : null}
        {showFinish ? (
          <span className="tile-finish">{finishShortLabel(finish)}</span>
        ) : null}
      </span>
      <span className="tile-name">{item.card.name}</span>
      <span className="tile-set">
        {item.card.setName} · {displayNumber(item.card)}
      </span>
      <span className="tile-price">
        {price != null ? money(price, currency) : "No price"}
      </span>
    </button>
  );
}
