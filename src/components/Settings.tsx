import { useEffect, useRef, useState } from "react";
import type { Currency } from "../types";
import { getApiKey, setApiKey } from "../lib/api";
import { exportJson, importJson } from "../lib/store";
import { Icon, Modal } from "./ui";

export function Settings({
  open,
  currency,
  onCurrency,
  visionOn,
  onVisionOn,
  onClose,
  onCleared,
  notify,
}: {
  open: boolean;
  currency: Currency;
  onCurrency: (currency: Currency) => void;
  visionOn: boolean;
  onVisionOn: (enabled: boolean) => void;
  onClose: () => void;
  onCleared: () => void;
  notify: (message: string) => void;
}) {
  const [key, setKey] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setKey(getApiKey());
    setConfirmClear(false);
  }, [open]);

  function download() {
    const blob = new Blob([exportJson()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `cardfolio-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    notify("Collection exported");
  }

  async function handleImport(file: File) {
    try {
      const text = await file.text();
      const { added } = importJson(text);
      notify(`Imported ${added} card${added === 1 ? "" : "s"}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Import failed");
    }
  }

  return (
    <Modal open={open} title="Settings" onClose={onClose}>
      <div className="settings">
        <section>
          <h3>Currency</h3>
          <div className="segmented" role="group" aria-label="Display currency">
            {(["EUR", "USD"] as Currency[]).map((option) => (
              <button
                key={option}
                aria-pressed={currency === option}
                onClick={() => onCurrency(option)}
              >
                {option === "EUR"
                  ? "Euro (Cardmarket)"
                  : "US dollar (TCGplayer)"}
              </button>
            ))}
          </div>
          <p>
            Values are shown in your chosen currency; the other one is always
            one glance away.
          </p>
        </section>

        <div className="divider" />

        <section>
          <h3>Vision model</h3>
          <div className="segmented" role="group" aria-label="Vision model">
            <button aria-pressed={visionOn} onClick={() => onVisionOn(true)}>
              On — fastest scans
            </button>
            <button aria-pressed={!visionOn} onClick={() => onVisionOn(false)}>
              Off — instant start
            </button>
          </div>
          <p>
            The on-device model (~67 MB, downloaded once) recognises cards from
            their artwork and makes scanning much faster. Turn it off to skip
            the download entirely — scanning then uses text and artwork-hash
            matching only.
          </p>
        </section>

        <div className="divider" />

        <section>
          <h3>Card database key</h3>
          <label className="field">
            <input
              value={key}
              onChange={(event) => setKey(event.target.value)}
              onBlur={() => setApiKey(key)}
              placeholder="Optional — paste a pokemontcg.io key"
              spellCheck={false}
              autoComplete="off"
              aria-label="API key"
            />
          </label>
          <p>
            The app works without a key (1,000 requests a day). A free key from{" "}
            <a
              href="https://dev.pokemontcg.io"
              target="_blank"
              rel="noreferrer"
            >
              dev.pokemontcg.io
            </a>{" "}
            raises that to 20,000. It is stored only in this browser.
          </p>
        </section>

        <div className="divider" />

        <section>
          <h3>Your data</h3>
          <p>
            Everything lives in this browser's local storage — no account, no
            server. Export a backup before clearing your browser data.
          </p>
          <div className="row">
            <button className="btn ghost sm" onClick={download}>
              <Icon name="upload" size={15} /> Export JSON
            </button>
            <button
              className="btn ghost sm"
              onClick={() => fileRef.current?.click()}
            >
              Import JSON
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void handleImport(file);
              }}
            />
          </div>
        </section>

        <div className="divider" />

        <section>
          <h3>Danger zone</h3>
          {confirmClear ? (
            <div className="row">
              <button
                className="btn danger sm"
                onClick={() => {
                  onCleared();
                  setConfirmClear(false);
                  onClose();
                }}
              >
                Yes, erase everything
              </button>
              <button
                className="btn quiet sm"
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              className="btn danger ghost sm"
              onClick={() => setConfirmClear(true)}
            >
              <Icon name="trash" size={15} /> Clear collection
            </button>
          )}
        </section>

        <div className="divider" />

        <p className="muted">
          Card data and prices from{" "}
          <a href="https://pokemontcg.io" target="_blank" rel="noreferrer">
            pokemontcg.io
          </a>
          . Cardfolio is a personal project, not affiliated with Nintendo,
          Creatures or The Pokémon Company.
        </p>
      </div>
    </Modal>
  );
}
