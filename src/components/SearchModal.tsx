import { useEffect, useRef, useState } from "react";
import type { CardInfo, Currency } from "../types";
import { parseNameNumber, searchCardsByName } from "../lib/api";
import { rankCandidates, type MatchCandidate } from "../lib/match";
import { CandidateRow } from "./CandidateRow";
import { Icon, Modal, Spinner } from "./ui";

export function SearchModal({
  open,
  prefill,
  currency,
  onClose,
  onAdd,
}: {
  open: boolean;
  prefill: string;
  currency: Currency;
  onClose: () => void;
  onAdd: (card: CardInfo) => void;
}) {
  const [query, setQuery] = useState(prefill);
  const [results, setResults] = useState<MatchCandidate[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery(prefill);
    setResults([]);
    setError("");
    setTouched(false);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [open, prefill]);

  async function run(term: string) {
    const name = term.trim();
    if (name.length < 2) return;
    setBusy(true);
    setError("");
    setTouched(true);
    try {
      const { name: cardName, number } = parseNameNumber(name);
      const cards = await searchCardsByName(cardName, {
        number,
        pageSize: 250,
      });
      setResults(
        rankCandidates(cards, { name: cardName, number }).slice(0, 40),
      );
      if (cards.length === 0)
        setError(
          "Nothing found. Pokémon names are often misspelled — try the first word only.",
        );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title="Add a card" onClose={onClose} wide>
      <form
        className="input-row"
        onSubmit={(event) => {
          event.preventDefault();
          void run(query);
        }}
      >
        <label className="search grow">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Card name + number, e.g. Charizard 4/102"
            spellCheck={false}
            autoComplete="off"
            aria-label="Search cards by name"
          />
        </label>
        <button
          className="btn primary"
          type="submit"
          disabled={busy || query.trim().length < 2}
        >
          {busy ? <Spinner size={15} /> : null}
          Search
        </button>
      </form>

      {error ? (
        <p className="error-line">
          <Icon name="alert" size={15} /> {error}
        </p>
      ) : null}

      <div className="cand-list tall">
        {busy && results.length === 0 ? (
          <>
            <div className="cand skeleton" />
            <div className="cand skeleton" />
            <div className="cand skeleton" />
          </>
        ) : (
          results.map((candidate) => (
            <CandidateRow
              key={candidate.card.id}
              card={candidate.card}
              currency={currency}
              reason={candidate.reason}
              onAdd={onAdd}
            />
          ))
        )}
      </div>

      {!busy && touched && results.length === 0 && !error ? (
        <p className="muted center">No cards matched that search.</p>
      ) : null}

      {!touched ? (
        <p className="muted center">
          Search the full Pokémon TCG database — every set, every printing.
        </p>
      ) : null}
    </Modal>
  );
}
