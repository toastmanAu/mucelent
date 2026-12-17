// The song: the preview plays while the key is on its way, then the "Unlocked" reveal, the full
// player with a download, and the iterations panel. Lyrics/style/kind come from the provider and
// are rendered as text only. Every src here is a blob: URL made by Job.tsx (CoverCard makes its own).

import { FiberTrail } from "./FiberTrail";
import { useState } from "react";
import type { ProviderClient, RequestView } from "../api/provider";
import type { ListenerNode } from "../fiber/ListenerNode";
import type { ProviderEntry } from "../state/flow";
import { CoverCard } from "./CoverCard";
import { affordable, laterIterations, type IterAction } from "../state/flow";
import { Spinner } from "./WalletParts";
import { AceMusicLink } from "../credits";

export interface SongProps {
  name: string;
  view: RequestView | null;
  unlocked: boolean;
  previewSrc: string | null;
  fullSrc: string | null;
  unlockError: string | null;
  costs: Record<string, number> | null;
  exhausted: boolean;
  busy: boolean;
  iterError: string | null;
  iterSrc: Record<number, string>;
  onIterate: (action: IterAction, instruction?: string) => void;
  onNewSong: () => void;
  /** What the cover card needs besides the view's `covers`; null while the provider's info is unknown. */
  cover: CoverContext | null;
  /** The hold invoice's payment hash, shown in the Fiber trail. */
  paymentHash: string;
  /** The provider's song model ("yue2", "ace"); undefined while its info is unknown. */
  songEngine?: string;
}

export interface CoverContext {
  provider: ProviderClient;
  node: ListenerNode;
  entry: ProviderEntry;
  requestId: string;
  onChanged: () => void;
}

function credits(n: number): string {
  return `${n} credit${n === 1 ? "" : "s"}`;
}

export function Song(p: SongProps) {
  const it0 = p.view?.iterations.find((i) => i.n === 0);
  const kind = it0?.kind === "instrumental" ? "instrumental" : "song";
  // ACE's licence: "ACE Music" linked where the music is played.
  const credit = kind === "song" && p.songEngine === "ace"
    ? <p className="body credit">Made with <AceMusicLink /></p> : null;
  return (
    <section className="song screen" aria-labelledby="song-title">
      {p.unlocked && p.fullSrc ? (
        <div className="card reveal">
          <p className="eyebrow">Your {kind} · <span className="eyebrow-name">{p.name}</span></p>
          <h2 id="song-title" className="title reveal-title">Unlocked</h2>
          <p className="body">The provider took your payment and your node received the key. The full {kind} was decrypted in this browser.</p>
          <audio className="player" controls src={p.fullSrc} data-testid="full-audio" />
          {credit}
          <div className="actions">
            <a className="btn btn-primary" href={p.fullSrc} download={`mucelent-${kind}.ogg`}>Download</a>
            <button type="button" className="btn btn-ghost" onClick={p.onNewSong}>Start a new song</button>
          </div>
          <FiberTrail stage="settled" paymentHash={p.paymentHash} name={p.name} />
        </div>
      ) : (
        <div className="card">
          <p className="eyebrow">Your {kind} · <span className="eyebrow-name">{p.name}</span></p>
          <h2 id="song-title" className="title">Your preview is ready</h2>
          {p.previewSrc
            ? <audio className="player" controls src={p.previewSrc} data-testid="preview-audio" />
            : <p className="body status"><Spinner />Loading the preview…</p>}
          {credit}
          <p className="body status locked"><Spinner />{p.unlocked ? "Decrypting the full song…" : `Unlocking when ${p.name} releases the key…`}</p>
          {p.unlockError && <p className="error-text" role="alert">{p.unlockError}</p>}
          <FiberTrail stage={p.unlocked ? "settled" : "delivered"} paymentHash={p.paymentHash} name={p.name} />
        </div>
      )}
      {p.unlocked && p.fullSrc && p.view?.covers && p.cover && <CoverCard {...p.cover} covers={p.view.covers} />}
      {p.unlocked && p.fullSrc && p.view && <Iterations {...p} view={p.view} kind={kind} />}
    </section>
  );
}

function Iterations(p: SongProps & { view: RequestView; kind: "song" | "instrumental" }) {
  const [instruction, setInstruction] = useState("");
  const left = p.view.creditsLeft;
  const costs = p.costs ?? {};
  const can = (a: IterAction) => !p.busy && p.costs !== null && affordable(costs, left, a, p.exhausted);
  const later = laterIterations(p.view);
  const cost = (a: IterAction) => (typeof costs[a] === "number" ? ` (${credits(costs[a]!)})` : "");

  return (
    <div className="card iterations" aria-labelledby="iter-title">
      <div className="iter-head">
        <h3 id="iter-title" className="subtitle">More versions</h3>
        <span className="pill" aria-live="polite">{`${credits(left)} left`}</span>
      </div>
      {p.iterError && <p className="error-text" role="alert">{p.iterError}</p>}
      <div className="actions">
        <button type="button" className="btn btn-secondary" disabled={!can(p.kind)} onClick={() => p.onIterate(p.kind)}>
          {`New version${cost(p.kind)}`}
        </button>
      </div>
      {p.kind === "song" && (
        <div className="rewrite">
          <div className="field">
            <label htmlFor="instruction">Lyrics rewrite (optional instruction)</label>
            <input
              id="instruction" className="input" maxLength={1000} value={instruction} placeholder="Make the chorus hopeful"
              onChange={(e) => setInstruction(e.target.value)} disabled={p.exhausted}
            />
          </div>
          <div className="actions">
            <button
              type="button" className="btn btn-secondary" disabled={!can("lyrics")}
              onClick={() => { p.onIterate("lyrics", instruction.trim() || undefined); setInstruction(""); }}
            >
              {`Rewrite lyrics${cost("lyrics")}`}
            </button>
          </div>
        </div>
      )}
      {later.length > 0 && (
        <ol className="iter-list">
          {later.map((it) => (
            <li key={it.n} className="iter">
              <span className="iter-name">{it.kind === "lyrics" ? `Lyrics rewrite ${it.n}` : `Version ${it.n + 1}`}</span>
              {it.pending && <span className="help status"><Spinner />Working on it…</span>}
              {it.failed && <span className="help">That one failed; its credits were returned.</span>}
              {!it.pending && !it.failed && it.kind === "lyrics" && <pre className="lyrics-text">{it.lyrics}</pre>}
              {!it.pending && !it.failed && it.kind !== "lyrics" && (p.iterSrc[it.n]
                ? <audio className="player" controls src={p.iterSrc[it.n]} data-testid={`iteration-${it.n}-audio`} />
                : <span className="help status"><Spinner />Loading…</span>)}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
