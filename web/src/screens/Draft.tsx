// Step 2: the provider's draft, editable. Free drafts are limited per client, per hour, by each provider
// (drafts_per_ip_per_hour in provider config); the provider does not say how many are left, so no count is
// shown. One primary action: choose who renders it.

import { lengthLabel } from "../state/flow";
import { useEffect, useRef, useState } from "react";
import { DraftLimitError, getSessionId, ProviderClient, type Kind } from "../api/provider";
import type { ProviderEntry } from "../state/flow";
import { DRAFT_LIMIT_MESSAGE, draftErrorMessage, presetStyle } from "./Idea";

export interface DraftText { lyrics: string; style: string }

export const MAX_LYRICS = 10_000;
export const MAX_STYLE = 500;

export interface DraftProps {
  idea: string;
  kind: Kind;
  /** The style preset chosen on the idea screen ("" = none): a redraft keeps it. */
  preset?: string;
  /** The instrumental's length in seconds: a redraft keeps it. */
  seconds?: number;
  draft: DraftText;
  /** Who wrote the current draft. */
  draftBy: ProviderEntry;
  /** Who would write a redraft now (skips providers out of drafts); null if nobody can. */
  drafter: ProviderEntry | null;
  onChange: (d: DraftText, by?: ProviderEntry) => void;
  onLimit: (providerUrl: string) => void;
  onBack: () => void;
  onNext: () => void;
}

export function Draft({ idea, kind, preset = "", seconds, draft, draftBy, drafter, onChange, onLimit, onBack, onNext }: DraftProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef<AbortController | null>(null);
  // A redraft can take ~2 minutes: one that lands after the listener left must not overwrite
  // anything (the lyrics may have been edited meanwhile on a later visit).
  useEffect(() => () => inflight.current?.abort(), []);

  const redraft = async () => {
    if (busy || !drafter) return;
    setBusy(true);
    setError(null);
    const ac = new AbortController();
    inflight.current = ac;
    try {
      const d = await new ProviderClient(drafter.url).draft(idea.trim(), kind, getSessionId(), ac.signal, presetStyle(preset, kind), seconds);
      if (ac.signal.aborted) return;
      onChange({ lyrics: d.lyrics, style: d.style }, drafter);
    } catch (e) {
      if (ac.signal.aborted) return;
      if (e instanceof DraftLimitError) {
        onLimit(drafter.url);
        setError(DRAFT_LIMIT_MESSAGE);
      } else {
        setError(draftErrorMessage(e, drafter.info.name));
      }
    } finally {
      if (!ac.signal.aborted) setBusy(false);
    }
  };

  const styleOk = draft.style.trim().length > 0;
  const redraftLabel = busy ? "Redrafting…"
    : drafter && drafter.url !== draftBy.url ? `Redraft with ${drafter.info.name}` : "Redraft";

  return (
    <section className="card screen" aria-labelledby="draft-title">
      <p className="eyebrow">Step 2 of 5 · Draft by <span className="eyebrow-name">{draftBy.info.name}</span></p>
      <h2 id="draft-title" className="title">{kind === "song" ? "Your lyrics and style" : "Your track brief"}</h2>
      <p className="body">Edit anything you like. The provider you pick next renders exactly this{kind === "instrumental" && seconds !== undefined ? `, ${lengthLabel(seconds)} long` : ""}.</p>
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
        <label htmlFor="style">{kind === "song" ? "Style" : "Track brief"}</label>
        {kind === "song" ? (
          <input
            id="style" className="input" maxLength={MAX_STYLE} value={draft.style}
            onChange={(e) => onChange({ ...draft, style: e.target.value })}
          />
        ) : (
          // The brief is one long line for the music model: shown wrapped, stored without line breaks.
          <textarea
            id="style" className="textarea" rows={5} maxLength={MAX_STYLE} value={draft.style}
            onChange={(e) => onChange({ ...draft, style: e.target.value.replace(/\s*\n\s*/g, " ") })}
          />
        )}
        {!styleOk && <span className="help">Describe the style so the provider knows what to render.</span>}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!styleOk || busy} onClick={onNext}>Choose a provider</button>
        <button type="button" className="btn btn-secondary" disabled={busy || !drafter} onClick={() => void redraft()}>{redraftLabel}</button>
        <button type="button" className="btn btn-ghost" onClick={onBack}>Change idea</button>
      </div>
      <p className="help">Free drafts are limited to 6 an hour with each provider.</p>
    </section>
  );
}
