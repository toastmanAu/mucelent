// Step 1: the listener types an idea and picks song or instrumental. One action: write the draft.

import { DEFAULT_INSTRUMENTAL_SECONDS, INSTRUMENTAL_LENGTHS, lengthLabel } from "../state/flow";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { DraftFailedError, DraftLimitError, getSessionId, ProviderBusyError, ProviderClient, ProviderError, ProviderHttpError, type Kind } from "../api/provider";
import type { Directory } from "../App";
import type { ProviderEntry } from "../state/flow";
import { presetById, STYLE_GROUPS, styleFor } from "../state/stylePresets";
import type { DraftText } from "./Draft";
import { RecordLoader } from "./WalletParts";

export interface IdeaProps {
  idea: string;
  kind: Kind;
  /** Chosen style preset id; "" = Surprise me (the model picks the style). */
  preset?: string;
  /** The instrumental's length in seconds; a song ignores it. */
  seconds?: number;
  directory: Directory;
  /** First online provider that supports `kind` and still has drafts this session; null if none. */
  drafter: ProviderEntry | null;
  /** True when providers for `kind` are online but all have hit this hour's draft limit. */
  allLimited: boolean;
  onIdea: (v: string) => void;
  onKind: (k: Kind) => void;
  onPreset?: (id: string) => void;
  onSeconds?: (seconds: number) => void;
  onDrafted: (d: DraftText, by: ProviderEntry) => void;
  /** The provider answered draft_limit: skip it for the rest of the session. */
  onLimit: (providerUrl: string) => void;
}

export const MAX_IDEA = 2000;
export const DRAFT_LIMIT_MESSAGE =
  "Free drafts are limited to 6 an hour with each provider — choose another provider or continue with these lyrics.";

/**
 * The draft ran out of time: the provider's own 504 (it then hands the draft back), an edge
 * 524/502/504 with no provider reason (Cloudflare gave up on the origin), or our own timeout,
 * which only fires after the provider's 90 s deadline has already handed the draft back.
 */
function isDraftTimeout(e: unknown): boolean {
  if (e instanceof ProviderError && e.reason === "draft_timeout") return true;
  if (e instanceof ProviderHttpError && e.reason === null && [502, 504, 524].includes(e.status)) return true;
  return e instanceof Error && e.name === "TimeoutError";
}

/** One sentence for a failed draft. Never echoes provider text. */
export function draftErrorMessage(e: unknown, name: string): string {
  if (e instanceof DraftLimitError) return DRAFT_LIMIT_MESSAGE;
  if (e instanceof ProviderBusyError) return `${name} is busy with paid songs, so free drafts are paused. This draft wasn't counted — try again in a few minutes.`;
  if (e instanceof DraftFailedError || (e instanceof ProviderError && e.reason === "broker_unavailable")) {
    return `${name} couldn't write a draft right now. This draft wasn't counted — try again in a moment.`;
  }
  if (isDraftTimeout(e)) return `${name} took too long to write the draft. This draft wasn't counted — try again.`;
  if (e instanceof ProviderError && e.reason === "unsupported_kind") return `${name} doesn't make that kind of track.`;
  return `${name} couldn't write a draft right now. Try again in a moment.`;
}

/** The draft's style for a preset id, or undefined for Surprise me / an unknown id. */
export function presetStyle(id: string | undefined, kind: Kind): string | undefined {
  const preset = id ? presetById(id) : undefined;
  return preset ? styleFor(preset, kind) : undefined;
}

// A song starts from what it is about; an instrumental has no words, so its note is about the sound
// itself and the drafting model turns it into a track brief.
const IDEA_COPY: Record<Kind, { title: string; label: string; placeholder: string; help?: string }> = {
  song: {
    title: "What should your song be about?",
    label: "Your idea",
    placeholder: "A night drive through a sleeping city, windows down",
  },
  instrumental: {
    title: "How should your track sound?",
    label: "Describe the track",
    placeholder: "Slow lo-fi beat around 80 BPM, dusty piano and soft drums, builds gently then fades",
    help: "Name instruments, a tempo, a mood or how it should build. The studio fills in whatever you leave out.",
  },
};

export function Idea({ idea, kind, preset = "", seconds = DEFAULT_INSTRUMENTAL_SECONDS, directory, drafter, allLimited, onIdea, onKind, onPreset, onSeconds, onDrafted, onLimit }: IdeaProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef<AbortController | null>(null);
  // A draft can take ~2 minutes: one that lands after the listener left must change nothing.
  useEffect(() => () => inflight.current?.abort(), []);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!drafter || busy || idea.trim() === "") return;
    setBusy(true);
    setError(null);
    const ac = new AbortController();
    inflight.current = ac;
    try {
      const d = await new ProviderClient(drafter.url).draft(idea.trim(), kind, getSessionId(), ac.signal, presetStyle(preset, kind), seconds);
      if (ac.signal.aborted) return;
      onDrafted({ lyrics: d.lyrics, style: d.style }, drafter);
    } catch (e) {
      if (ac.signal.aborted) return;
      if (e instanceof DraftLimitError) {
        onLimit(drafter.url); // the next provider (if any) drafts instead
        setError(`Free drafts are limited to 6 an hour with each provider, and ${drafter.info.name} has none left for you this hour.`);
      } else {
        setError(draftErrorMessage(e, drafter.info.name));
      }
    } finally {
      if (!ac.signal.aborted) setBusy(false);
    }
  };

  const none = directory.status !== "loading" && drafter === null && !allLimited;

  const copy = IDEA_COPY[kind];
  return (
    <form className="card screen" onSubmit={(e) => void submit(e)} aria-labelledby="idea-title">
      <p className="eyebrow">Step 1 of 5 · Your idea</p>
      <h2 id="idea-title" className="title">{copy.title}</h2>
      <div className="field">
        <label htmlFor="idea">{copy.label}</label>
        <textarea
          id="idea" className="textarea" rows={4} maxLength={MAX_IDEA} value={idea}
          placeholder={copy.placeholder} aria-describedby={copy.help ? "idea-help" : undefined}
          onChange={(e) => onIdea(e.target.value)}
        />
        {copy.help && <span id="idea-help" className="help">{copy.help}</span>}
      </div>
      <div className="field">
        <label htmlFor="style">Style</label>
        <select id="style" className="select" value={presetById(preset) ? preset : ""}
          aria-describedby={presetById(preset) ? "style-help" : undefined}
          onChange={(e) => onPreset?.(e.target.value)}>
          <option value="">Surprise me</option>
          {STYLE_GROUPS.map((g) => (
            <optgroup key={g.genre} label={g.genre}>
              {g.presets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </optgroup>
          ))}
        </select>
        {presetById(preset) && <p id="style-help" className="help">Just describe what the song is about. The style is set.</p>}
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
      {kind === "instrumental" && (
        <div className="field">
          <label htmlFor="length">Length</label>
          <select id="length" className="select" value={seconds} onChange={(e) => onSeconds?.(Number(e.target.value))}>
            {INSTRUMENTAL_LENGTHS.map((s) => <option key={s} value={s}>{lengthLabel(s)}</option>)}
          </select>
        </div>
      )}
      {directory.status === "loading" && <p className="help">Looking for providers…</p>}
      {none && (
        <div className="empty" role="status">
          <p className="body">No provider is online for {kind === "song" ? "songs" : "instrumentals"} right now. Try again in a minute.</p>
        </div>
      )}
      {allLimited && drafter === null && <p className="body warn" role="status">Free drafts are limited to 6 an hour with each provider, and you've used them all this hour. Try again later.</p>}
      {drafter && <p className="help">The draft is written by <span className="name">{drafter.info.name}</span>. Drafts are free.</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {busy && (<><RecordLoader /><p className="body status loader-caption" role="status">Writing your draft. This takes about half a minute.</p></>)}
      <div className="actions">
        <button type="submit" className="btn btn-primary" disabled={!drafter || busy || idea.trim() === ""}>
          {busy ? "Writing…" : "Write the draft"}
        </button>
      </div>
    </form>
  );
}
