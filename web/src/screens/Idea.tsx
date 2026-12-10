// Step 1: the listener types an idea and picks song or instrumental. One action: write the draft.

import { useRef, useState, type FormEvent } from "react";
import { DraftLimitError, getSessionId, ProviderClient, ProviderError, type Kind } from "../api/provider";
import type { Directory } from "../App";
import type { ProviderEntry } from "../state/flow";
import type { DraftText } from "./Draft";

export interface IdeaProps {
  idea: string;
  kind: Kind;
  directory: Directory;
  /** First online provider that supports `kind`; null if none. */
  drafter: ProviderEntry | null;
  onIdea: (v: string) => void;
  onKind: (k: Kind) => void;
  onDrafted: (d: DraftText) => void;
}

export const MAX_IDEA = 2000;

/** One sentence for a failed draft. Never echoes provider text. */
export function draftErrorMessage(e: unknown, name: string): string {
  if (e instanceof DraftLimitError) return `You've used all your drafts with ${name} for this session.`;
  if (e instanceof ProviderError && e.reason === "draft_timeout") return `${name} took too long to write the draft. Try again.`;
  if (e instanceof ProviderError && e.reason === "unsupported_kind") return `${name} doesn't make that kind of track.`;
  return `${name} couldn't write a draft right now. Try again in a moment.`;
}

export function Idea({ idea, kind, directory, drafter, onIdea, onKind, onDrafted }: IdeaProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef<AbortController | null>(null);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!drafter || busy || idea.trim() === "") return;
    setBusy(true);
    setError(null);
    const ac = new AbortController();
    inflight.current = ac;
    try {
      const d = await new ProviderClient(drafter.url).draft(idea.trim(), kind, getSessionId(), ac.signal);
      onDrafted({ lyrics: d.lyrics, style: d.style, draftsUsed: 1 });
    } catch (e) {
      if (!ac.signal.aborted) setError(draftErrorMessage(e, drafter.info.name));
    } finally {
      if (!ac.signal.aborted) setBusy(false);
    }
  };

  const none = directory.status !== "loading" && drafter === null;

  return (
    <form className="card screen" onSubmit={(e) => void submit(e)} aria-labelledby="idea-title">
      <p className="eyebrow">Step 1 of 5 · Your idea</p>
      <h2 id="idea-title" className="title">What should your song be about?</h2>
      <div className="field">
        <label htmlFor="idea">Your idea</label>
        <textarea
          id="idea" className="textarea" rows={4} maxLength={MAX_IDEA} value={idea}
          placeholder="A night drive through a sleeping city, windows down"
          onChange={(e) => onIdea(e.target.value)}
        />
      </div>
      <fieldset className="choice">
        <legend className="label">Make it</legend>
        {(["song", "instrumental"] as const).map((k) => (
          <label key={k} className={`choice-option${kind === k ? " is-selected" : ""}`}>
            <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => onKind(k)} />
            <span>{k === "song" ? "A song with vocals" : "An instrumental"}</span>
          </label>
        ))}
      </fieldset>
      {directory.status === "loading" && <p className="help">Looking for providers…</p>}
      {none && (
        <div className="empty" role="status">
          <p className="body">No provider is online for {kind === "song" ? "songs" : "instrumentals"} right now. Try again in a minute.</p>
        </div>
      )}
      {drafter && <p className="help">The draft is written by <span className="name">{drafter.info.name}</span>. Drafts are free.</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="btn btn-primary" disabled={!drafter || busy || idea.trim() === ""}>
          {busy ? "Writing…" : "Write the draft"}
        </button>
      </div>
    </form>
  );
}
