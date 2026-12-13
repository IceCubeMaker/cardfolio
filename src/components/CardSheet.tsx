import { useEffect } from "react";
import type { Condition, Currency, OwnedCard } from "../types";
import { finishLabel, finishesAreHolo } from "../lib/api";
import {
  CONDITIONS,
  CONDITION_FACTOR,
  displayNumber,
  effectiveFinish,
  money,
  priceOf,
  proxiedImageUrl,
  relativeTime,
} from "../lib/format";
import { Icon } from "./ui";

export function CardSheet({
  item,
  currency,
  onClose,
  onQuantity,
  onCondition,
  onFinish,
  onRemove,
}: {
  item: OwnedCard;
  currency: Currency;
  onClose: () => void;
  onQuantity: (quantity: number) => void;
  onCondition: (condition: Condition) => void;
  onFinish: (finish: string) => void;
  onRemove: () => void;
}) {
  const card = item.card;
  const finish = effectiveFinish(item);
  const price = priceOf(card, currency, finish);
  const otherCurrency: Currency = currency === "EUR" ? "USD" : "EUR";
  const otherPrice = priceOf(card, otherCurrency, finish);
  const condition =
    CONDITIONS.find((c) => c.value === item.condition) ?? CONDITIONS[0];
  const adjusted =
    price != null ? price * CONDITION_FACTOR[item.condition] : undefined;
  const inferredFinish = finishesAreHolo(card.rarity) ? "holofoil" : "normal";
  // The database only lists finishes it has prices for, and is not always
  // complete, so the three common prints are always offered. A finish without
  // its own price is valued at the card's main price, and says so.
  const known = card.finishes?.length
    ? card.finishes
    : [{ id: inferredFinish, label: finishLabel(inferredFinish) }];
  const finishOptions = [
    ...known.map((f) => ({ ...f, priced: f.usd != null || f.eur != null })),
    ...["normal", "holofoil", "reverseHolofoil"]
      .filter((id) => !known.some((f) => f.id === id))
      .map((id) => ({ id, label: finishLabel(id), priced: false })),
  ];
  const selectedFinish = finish ?? known[0].id;
  const finishUnpriced = !finishOptions.find((f) => f.id === selectedFinish)
    ?.priced;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  return (
    <>
      <div className="sheet-backdrop" onMouseDown={onClose} />
      <aside
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={card.name}
      >
        <div className="sheet-head">
          <p className="micro">In your collection</p>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="close" />
          </button>
        </div>

        <div className="sheet-scroll">
          <div className="sheet-art">
            <img
              src={proxiedImageUrl(card.imageLarge)}
              data-fallback={card.imageLarge}
              alt={card.name}
              crossOrigin="anonymous"
              onError={(e) => {
                const t = e.currentTarget;
                if (t.dataset.fallback) {
                  t.src = t.dataset.fallback;
                  delete t.dataset.fallback;
                }
              }}
            />
          </div>

          <div className="sheet-title">
            <h2>{card.name}</h2>
            <p>
              {card.setName} · {displayNumber(card)}
              {card.rarity ? ` · ${card.rarity}` : ""}
            </p>
          </div>

          <div className="price-block">
            <div>
              <span className="micro">Market price</span>
              <strong className="price-main">
                {price != null ? money(price, currency) : "—"}
              </strong>
            </div>
            <div>
              <span className="micro">{otherCurrency}</span>
              <span className="price-alt">
                {otherPrice != null ? money(otherPrice, otherCurrency) : "—"}
              </span>
            </div>
          </div>

          <p className="source">
            {card.price.eur != null
              ? "Cardmarket trend price"
              : "TCGplayer market price"}
            {card.price.updatedAt
              ? ` · source updated ${relativeTime(card.price.updatedAt)}`
              : ""}
            . Tap “Refresh prices” on the collection page to re-price.
          </p>

          <div className="sheet-row">
            <span className="field-label">Quantity</span>
            <div className="stepper">
              <button
                onClick={() => onQuantity(item.quantity - 1)}
                aria-label="Decrease quantity"
              >
                <Icon name="minus" size={15} />
              </button>
              <output aria-live="polite">{item.quantity}</output>
              <button
                onClick={() => onQuantity(item.quantity + 1)}
                aria-label="Increase quantity"
              >
                <Icon name="plus" size={15} />
              </button>
            </div>
          </div>

          <div className="sheet-row">
            <label className="field-label" htmlFor="condition-select">
              Condition
            </label>
            <select
              id="condition-select"
              value={item.condition}
              onChange={(event) => onCondition(event.target.value as Condition)}
            >
              {CONDITIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className="sheet-row">
            <label className="field-label" htmlFor="finish-select">
              Finish
            </label>
            <select
              id="finish-select"
              value={selectedFinish}
              onChange={(event) => onFinish(event.target.value)}
            >
              {finishOptions.map((option) => {
                const optionPrice = option.priced
                  ? priceOf(card, currency, option.id)
                  : undefined;
                return (
                  <option key={option.id} value={option.id}>
                    {option.label}
                    {optionPrice != null
                      ? ` · ${money(optionPrice, currency)}`
                      : option.priced
                        ? ""
                        : " · no price data"}
                  </option>
                );
              })}
            </select>
          </div>
          {finishUnpriced && (
            <p className="est">
              No separate price for this finish; valued at the card's main
              price.
            </p>
          )}

          <p className="est">
            {condition.note}. Estimated value for this condition:{" "}
            <strong>
              {adjusted != null
                ? money(adjusted * item.quantity, currency)
                : "unknown"}
            </strong>
            {item.quantity > 1 ? ` for ${item.quantity}` : ""}.
          </p>

          <div className="sheet-links">
            {card.tcgUrl ? (
              <a
                className="link-btn"
                href={card.tcgUrl}
                target="_blank"
                rel="noreferrer"
              >
                TCGplayer listing <Icon name="external" size={13} />
              </a>
            ) : null}
            {card.cmUrl ? (
              <a
                className="link-btn"
                href={card.cmUrl}
                target="_blank"
                rel="noreferrer"
              >
                Cardmarket listing <Icon name="external" size={13} />
              </a>
            ) : null}
          </div>

          <button className="btn danger ghost full" onClick={onRemove}>
            <Icon name="trash" size={15} /> Remove from collection
          </button>
        </div>
      </aside>
    </>
  );
}
