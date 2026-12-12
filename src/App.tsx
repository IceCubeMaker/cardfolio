import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CardInfo, Condition, Currency } from "./types";
import { fetchCardsByIds } from "./lib/api";
import {
  addCard,
  applyCardData,
  applyPrices,
  clearAll,
  findEntry,
  removeCard,
  setCondition,
  setFinish,
  setQuantity,
  useCollection,
} from "./lib/store";
import { money, plural, pricesStale, sortItems } from "./lib/format";
import { setVisionEnabled, visionEnabled } from "./lib/embed";
import { CardTile, EmptyCollection, Summary } from "./components/Collection";
import { Scan } from "./components/Scan";
import { SearchModal } from "./components/SearchModal";
import { CardSheet } from "./components/CardSheet";
import { Settings } from "./components/Settings";
import { Icon, Toast } from "./components/ui";

const CURRENCY_KEY = "cardfolio.currency";

function loadCurrency(): Currency {
  try {
    return localStorage.getItem(CURRENCY_KEY) === "USD" ? "USD" : "EUR";
  } catch {
    return "EUR";
  }
}

const SORTS: { value: "added" | "value" | "name"; label: string }[] = [
  { value: "added", label: "Recent" },
  { value: "value", label: "Value" },
  { value: "name", label: "A–Z" },
];

function initialView(): "collection" | "scan" {
  try {
    return new URLSearchParams(window.location.search).get("view") === "scan"
      ? "scan"
      : "collection";
  } catch {
    return "collection";
  }
}

export default function App() {
  const { items, pricesUpdatedAt, totals } = useCollection();
  const [view, setView] = useState<"collection" | "scan">(initialView);
  const [currency, setCurrencyState] = useState<Currency>(loadCurrency);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"added" | "value" | "name">("added");
  const [detailUid, setDetailUid] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchPrefill, setSearchPrefill] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [visionOn, setVisionOnState] = useState<boolean>(() => visionEnabled());
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);

  const notify = useCallback((text: string) => {
    setToast({ id: Date.now() + Math.random(), text });
  }, []);

  // Backfill finish data on entries saved before finish pricing existed,
  // so every card gets its Finish picker. Runs once per load, silently.
  const backfilledRef = useRef(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const pricesUpdatedAtRef = useRef(pricesUpdatedAt);
  pricesUpdatedAtRef.current = pricesUpdatedAt;
  const refreshInFlightRef = useRef(false);
  const lastAutoRefreshRef = useRef(0);
  useEffect(() => {
    if (backfilledRef.current) return;
    backfilledRef.current = true;
    const missing = items.filter((item) => !item.card.finishes?.length);
    if (missing.length === 0) return;
    void fetchCardsByIds(missing.map((item) => item.card.id))
      .then((fresh) => {
        if (fresh.length > 0) applyCardData(fresh);
      })
      .catch(() => undefined);
    // Intentionally run once with the initially loaded collection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Deep links: ?view=scan, ?card=<uid>, ?open=settings|search
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const cardUid = params.get("card");
    const open = params.get("open");
    if (cardUid) setDetailUid(cardUid);
    if (open === "settings") setSettingsOpen(true);
    if (open === "search") setSearchOpen(true);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (view === "scan") params.set("view", "scan");
    else params.delete("view");
    const query = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${query ? `?${query}` : ""}`,
    );
  }, [view]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const setCurrency = useCallback((next: Currency) => {
    setCurrencyState(next);
    try {
      localStorage.setItem(CURRENCY_KEY, next);
    } catch {
      /* private mode */
    }
  }, []);

  const add = useCallback(
    (card: CardInfo, scanned: boolean) => {
      const before = findEntry(card.id, "NM");
      addCard(card, { scanned });
      notify(
        before
          ? `${card.name} — now ×${before.quantity + 1}`
          : `${card.name} added to your collection`,
      );
    },
    [notify],
  );

  const refreshPrices = useCallback(
    async (announce = true) => {
      if (itemsRef.current.length === 0 || refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      setRefreshing(true);
      try {
        const fresh = await fetchCardsByIds(
          itemsRef.current.map((item) => item.card.id),
        );
        const updated = applyPrices(fresh);
        if (announce) {
          notify(
            updated > 0
              ? `Prices refreshed for ${plural(updated, "entry", "entries")}`
              : "No fresh prices available right now",
          );
        }
      } catch (err) {
        if (announce) {
          notify(
            err instanceof Error ? err.message : "Could not refresh prices",
          );
        }
      } finally {
        refreshInFlightRef.current = false;
        setRefreshing(false);
        lastAutoRefreshRef.current = Date.now();
      }
    },
    [notify],
  );

  // Keep prices fresh without being asked: on load and whenever the tab
  // becomes visible again, if the last refresh is stale. Failed attempts
  // retry at most once an hour; the manual button still works any time.
  useEffect(() => {
    const maybeAutoRefresh = () => {
      if (Date.now() - lastAutoRefreshRef.current < 60 * 60 * 1000) return;
      if (!pricesStale(pricesUpdatedAtRef.current, Date.now())) return;
      void refreshPrices(false);
    };
    maybeAutoRefresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") maybeAutoRefresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q
      ? items.filter((item) =>
          `${item.card.name} ${item.card.setName} ${item.card.number}`
            .toLowerCase()
            .includes(q),
        )
      : items;
    return sortItems(base, sort, currency);
  }, [items, query, sort, currency]);

  const primaryValue = currency === "EUR" ? totals.valueEur : totals.valueUsd;
  const detailItem = items.find((item) => item.uid === detailUid) ?? null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <button
            className="brand"
            onClick={() => setView("collection")}
            aria-label="Cardfolio home"
          >
            <img className="brand-mark" src="./icon.svg" alt="" />
            <span className="brand-name">
              Cardfol<em>io</em>
            </span>
          </button>

          <nav className="tabs" aria-label="Views">
            <button
              aria-current={view === "collection" ? "page" : undefined}
              onClick={() => setView("collection")}
            >
              Collection
            </button>
            <button
              aria-current={view === "scan" ? "page" : undefined}
              onClick={() => setView("scan")}
            >
              Scan
            </button>
          </nav>

          <div className="topbar-right">
            {items.length > 0 ? (
              <div className="chip">
                <span className="micro">Value</span>
                <strong>{money(primaryValue, currency)}</strong>
              </div>
            ) : null}
            <button
              className="icon-btn"
              onClick={() => setSettingsOpen(true)}
              aria-label="Settings"
            >
              <Icon name="gear" />
            </button>
          </div>
        </div>
      </header>

      {view === "collection" ? (
        <main className="shell page">
          {items.length > 0 ? (
            <>
              <Summary
                items={items}
                currency={currency}
                pricesUpdatedAt={pricesUpdatedAt}
                refreshing={refreshing}
                onRefresh={() => void refreshPrices()}
              />

              <div className="toolbar">
                <label className="search">
                  <Icon name="search" size={16} />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search your collection"
                    aria-label="Search your collection"
                    spellCheck={false}
                  />
                </label>
                <div className="toolbar-right">
                  <div
                    className="segmented"
                    role="group"
                    aria-label="Sort collection"
                  >
                    {SORTS.map((option) => (
                      <button
                        key={option.value}
                        aria-pressed={sort === option.value}
                        onClick={() => setSort(option.value)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                  <button
                    className="btn primary sm"
                    onClick={() => {
                      setSearchPrefill("");
                      setSearchOpen(true);
                    }}
                  >
                    <Icon name="plus" size={15} /> Add card
                  </button>
                </div>
              </div>

              {filtered.length > 0 ? (
                <div className="grid">
                  {filtered.map((item) => (
                    <CardTile
                      key={item.uid}
                      item={item}
                      currency={currency}
                      onOpen={() => setDetailUid(item.uid)}
                    />
                  ))}
                </div>
              ) : (
                <p className="grid-note">
                  No cards match “{query}”.{" "}
                  <button className="link-btn" onClick={() => setQuery("")}>
                    Clear search
                  </button>
                </p>
              )}
            </>
          ) : (
            <EmptyCollection
              onScan={() => setView("scan")}
              onManual={() => {
                setSearchPrefill("");
                setSearchOpen(true);
              }}
            />
          )}
        </main>
      ) : (
        <main className="shell">
          <Scan
            currency={currency}
            onAdd={(card) => add(card, true)}
            onManualSearch={(prefill) => {
              setSearchPrefill(prefill);
              setSearchOpen(true);
            }}
          />
        </main>
      )}

      <SearchModal
        open={searchOpen}
        prefill={searchPrefill}
        currency={currency}
        onClose={() => setSearchOpen(false)}
        onAdd={(card) => add(card, false)}
      />

      {detailItem ? (
        <CardSheet
          item={detailItem}
          currency={currency}
          onClose={() => setDetailUid(null)}
          onQuantity={(quantity) => {
            if (quantity <= 0) {
              removeCard(detailItem.uid);
              setDetailUid(null);
              notify("Removed from collection");
            } else {
              setQuantity(detailItem.uid, quantity);
            }
          }}
          onCondition={(condition: Condition) =>
            setCondition(detailItem.uid, condition)
          }
          onFinish={(finish: string) => setFinish(detailItem.uid, finish)}
          onRemove={() => {
            removeCard(detailItem.uid);
            setDetailUid(null);
            notify("Removed from collection");
          }}
        />
      ) : null}

      <Settings
        open={settingsOpen}
        currency={currency}
        onCurrency={setCurrency}
        visionOn={visionOn}
        onVisionOn={(enabled) => {
          setVisionEnabled(enabled);
          setVisionOnState(enabled);
        }}
        onClose={() => setSettingsOpen(false)}
        onCleared={() => {
          clearAll();
          notify("Collection cleared");
        }}
        notify={notify}
      />

      <Toast message={toast?.text ?? null} />
    </div>
  );
}
