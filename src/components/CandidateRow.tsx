import type { CardInfo, Currency } from "../types";
import { displayNumber, money, priceOf, proxiedImageUrl } from "../lib/format";
import { Icon } from "./ui";

export function CandidateRow({
  card,
  currency,
  reason,
  added,
  onAdd,
}: {
  card: CardInfo;
  currency: Currency;
  reason?: string;
  added?: boolean;
  onAdd: (card: CardInfo) => void;
}) {
  const price = priceOf(card, currency);
  return (
    <div className={`cand${added ? " cand-added" : ""}`}>
      <img
        className="cand-img"
        src={proxiedImageUrl(card.imageSmall)}
        data-fallback={card.imageSmall}
        alt=""
        loading="lazy"
        width={46}
        height={64}
        crossOrigin="anonymous"
        onError={(e) => {
          const t = e.currentTarget;
          if (t.dataset.fallback) {
            t.src = t.dataset.fallback;
            delete t.dataset.fallback;
          }
        }}
      />
      <div className="cand-main">
        <span className="cand-name">{card.name}</span>
        <span className="cand-meta">
          {card.setName} · {displayNumber(card)}
          {card.rarity ? ` · ${card.rarity}` : ""}
          {card.finishes && card.finishes.length > 1
            ? ` · ${card.finishes.map((f) => f.label).join(" / ")}`
            : ""}
        </span>
        {reason ? <span className="cand-reason">{reason}</span> : null}
      </div>
      <div className="cand-right">
        <span className="cand-price">
          {price != null ? money(price, currency) : "—"}
        </span>
        <button
          type="button"
          className={`btn xs ${added ? "ghost" : "primary"}`}
          onClick={() => onAdd(card)}
          aria-label={`Add ${card.name}`}
        >
          {added ? (
            <>
              <Icon name="check" size={14} /> Added
            </>
          ) : (
            "Add"
          )}
        </button>
      </div>
    </div>
  );
}
