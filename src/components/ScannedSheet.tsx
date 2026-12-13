import { useEffect, useState } from "react";
import type { Condition, Currency } from "../types";
import { CONDITIONS, displayNumber, itemValue, money, proxiedImageUrl } from "../lib/format";
import { entryFinish, type ScannedEntry } from "../lib/basket";
import { Icon } from "./ui";

/** Below this the scanner was not sure, so the row is flagged for checking. */
const CHECK_BELOW = 70;

function FinishSelect({
  entry,
  onFinish,
}: {
  entry: ScannedEntry;
  onFinish: (finish: string) => void;
}) {
  const finishes = entry.card.finishes ?? [];
  const value = entryFinish(entry) ?? "";
  if (finishes.length === 0) {
    return (
      <select
        className="batch-select"
        value={value}
        onChange={(event) => onFinish(event.target.value)}
        aria-label="Finish"
      >
        <option value={value}>{value === "holofoil" ? "Holofoil" : "Normal"}</option>
      </select>
    );
  }
  return (
    <select
      className="batch-select"
      value={value}
      onChange={(event) => onFinish(event.target.value)}
      aria-label="Finish"
    >
      {finishes.map((finish) => (
        <option key={finish.id} value={finish.id}>
          {finish.label}
        </option>
      ))}
    </select>
  );
}

function ScannedRow({
  entry,
  currency,
  onUpdate,
  onRemove,
  onChangeCard,
}: {
  entry: ScannedEntry;
  currency: Currency;
  onUpdate: (patch: Partial<ScannedEntry>) => void;
  onRemove: () => void;
  onChangeCard: () => void;
}) {
  const unit = itemValue(entry, currency);
  const low = entry.confidence != null && entry.confidence < CHECK_BELOW;
  return (
    <div className={`batch-row${low ? " batch-row-low" : ""}`}>
      <img
        className="batch-img"
        src={proxiedImageUrl(entry.card.imageSmall)}
        data-fallback={entry.card.imageSmall}
        alt=""
        loading="lazy"
        width={46}
        height={64}
        crossOrigin="anonymous"
        onError={(event) => {
          const img = event.currentTarget;
          if (img.dataset.fallback) {
            img.src = img.dataset.fallback;
            delete img.dataset.fallback;
          }
        }}
      />

      <div className="batch-main">
        <div className="batch-title">
          <span className="batch-name">{entry.card.name}</span>
          {low ? (
            <span className="batch-flag" title="Low confidence — check the card">
              <Icon name="alert" size={12} /> check
            </span>
          ) : null}
        </div>
        <span className="batch-meta">
          {entry.card.setName} · {displayNumber(entry.card)}
          {entry.readNumber
            ? ` · read #${entry.readNumber}`
            : ""}
        </span>

        <div className="batch-controls">
          <select
            className="batch-select"
            value={entry.condition}
            onChange={(event) =>
              onUpdate({ condition: event.target.value as Condition })
            }
            aria-label="Condition"
            title="Condition"
          >
            {CONDITIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <FinishSelect
            entry={entry}
            onFinish={(finish) => onUpdate({ finish })}
          />
        </div>
      </div>

      <div className="batch-right">
        <div className="stepper batch-stepper">
          <button
            type="button"
            onClick={() => onUpdate({ quantity: entry.quantity - 1 })}
            aria-label={`One fewer ${entry.card.name}`}
          >
            <Icon name="minus" size={14} />
          </button>
          <output>{entry.quantity}</output>
          <button
            type="button"
            onClick={() => onUpdate({ quantity: entry.quantity + 1 })}
            aria-label={`One more ${entry.card.name}`}
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
        <span className="batch-price">
          {unit != null ? money(unit * entry.quantity, currency) : "—"}
        </span>
        <div className="batch-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={onChangeCard}
            aria-label={`Change card for ${entry.card.name}`}
            title="Wrong card? Pick another"
          >
            <Icon name="search" size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onRemove}
            aria-label={`Remove ${entry.card.name} from the list`}
            title="Remove from the list"
          >
            <Icon name="trash" size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function ScannedSheet({
  open,
  entries,
  currency,
  count,
  onClose,
  onUpdate,
  onRemove,
  onChangeCard,
  onCommit,
  onClear,
}: {
  open: boolean;
  entries: ScannedEntry[];
  currency: Currency;
  count: number;
  onClose: () => void;
  onUpdate: (id: string, patch: Partial<ScannedEntry>) => void;
  onRemove: (id: string) => void;
  onChangeCard: (entry: ScannedEntry) => void;
  onCommit: () => void;
  onClear: () => void;
}) {
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const total = entries.reduce(
    (sum, entry) =>
      sum + (itemValue(entry, currency) ?? 0) * entry.quantity,
    0,
  );
  const unpriced = entries.some(
    (entry) => itemValue(entry, currency) == null,
  );

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} />
      <aside
        className="sheet batch"
        role="dialog"
        aria-modal="true"
        aria-label="Scanned cards"
      >
        <header className="sheet-head">
          <div>
            <p className="micro">Scanned list</p>
            <h2>
              {count > 0
                ? `${count} ${count === 1 ? "card" : "cards"} to add`
                : "Nothing scanned yet"}
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="sheet-scroll batch-list">
          {entries.length === 0 ? (
            <div className="batch-empty">
              <Icon name="scan" size={26} />
              <p>
                Scan cards with <strong>Auto-scan</strong> on and they collect
                here. Nothing is added to your collection until you say so.
              </p>
              <button type="button" className="btn ghost sm" onClick={onClose}>
                Back to the camera
              </button>
            </div>
          ) : (
            entries.map((entry) => (
              <ScannedRow
                key={entry.id}
                entry={entry}
                currency={currency}
                onUpdate={(patch) => onUpdate(entry.id, patch)}
                onRemove={() => onRemove(entry.id)}
                onChangeCard={() => onChangeCard(entry)}
              />
            ))
          )}
        </div>

        {entries.length > 0 ? (
          <footer className="batch-foot">
            <div className="batch-sum">
              <span className="micro">Estimated value</span>
              <strong>{money(total, currency)}</strong>
              {unpriced ? <span className="batch-note">some unpriced</span> : null}
            </div>
            <div className="batch-foot-actions">
              {confirmClear ? (
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() => {
                    setConfirmClear(false);
                    onClear();
                  }}
                >
                  Discard {count === 1 ? "it" : "all"}?
                </button>
              ) : (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => setConfirmClear(true)}
                >
                  Clear list
                </button>
              )}
              <button type="button" className="btn primary" onClick={onCommit}>
                <Icon name="check" size={15} /> Add {count} to collection
              </button>
            </div>
          </footer>
        ) : null}
      </aside>
    </>
  );
}
