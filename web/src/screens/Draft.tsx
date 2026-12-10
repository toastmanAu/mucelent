// Step 2: the provider's draft, editable. Redrafts are limited by the provider (3 per session).
// One primary action: choose who renders it.

import { useState } from "react";
import { getSessionId, ProviderClient, type Kind } from "../api/provider";
import type { ProviderEntry } from "../state/flow";
import { draftErrorMessage } from "./Idea";

export interface DraftText { lyrics: string; style: string; draftsUsed: number }

/** The provider's limit (service.py DRAFTS_PER_SESSION). */
export const DRAFTS_PER_SESSION = 3;
export const MAX_LYRICS = 10_000;
export const MAX_STYLE = 500;

export interface DraftProps {
  idea: string;
  kind: Kind;
  draft: DraftText;
  drafter: ProviderEntry;
  onChange: (d: DraftText) => void;
  onBack: () => void;
  onNext: () => void;
}

export function Draft({ idea, kind, draft, drafter, onChange, onBack, onNext }: DraftProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(false);
  const left = Math.max(0, DRAFTS_PER_SESSION - draft.draftsUsed);

  const redraft = async () => {
    if (busy || left === 0) return;
    setBusy(true);
    setError(null);
    try {
      const d = await new ProviderClient(drafter.url).draft(idea.trim(), kind, getSessionId());
      onChange({ lyrics: d.lyrics, style: d.style, draftsUsed: draft.draftsUsed + 1 });
    } catch (e) {
      const msg = draftErrorMessage(e, drafter.info.name);
      if (msg.startsWith("You've used all")) setLimit(true);
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const styleOk = draft.style.trim().length > 0;

  return (
    <section className="card screen" aria-labelledby="draft-title">
      <p className="eyebrow">Step 2 of 5 · Draft by <span className="eyebrow-name">{drafter.info.name}</span></p>
      <h2 id="draft-title" className="title">{kind === "song" ? "Your lyrics and style" : "Your style"}</h2>
      <p className="body">Edit anything you like. The provider you pick next renders exactly this.</p>
      {kind === "song" && (
        <div className="field">
          <label htmlFor="lyrics">Lyrics</label>
          <textarea
            id="lyrics" className="textarea lyrics" rows={10} maxLength={MAX_LYRICS} value={draft.lyrics}
            onChange={(e) => onChange({ ...draft, lyrics: e.target.value })}
          />
        </div>
      )}
      <div className="field">
        <label htmlFor="style">Style</label>
        <input
          id="style" className="input" maxLength={MAX_STYLE} value={draft.style}
          onChange={(e) => onChange({ ...draft, style: e.target.value })}
        />
        {!styleOk && <span className="help">Describe the style so the provider knows what to render.</span>}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!styleOk || busy} onClick={onNext}>Choose a provider</button>
        <button type="button" className="btn btn-secondary" disabled={busy || left === 0 || limit} onClick={() => void redraft()}>
          {busy ? "Redrafting…" : `Redraft (${left} left)`}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onBack}>Change idea</button>
      </div>
    </section>
  );
}
