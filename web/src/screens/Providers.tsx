// Step 3: who renders it. Cards show price, kinds, credit table and queue ETA; offline, full or unsuitable
// providers are shown but cannot be chosen. Provider strings are rendered as text only.

import type { Kind } from "../api/provider";
import { formatEta, unavailable, type ProviderEntry, type Unavailable } from "../state/flow";
import { formatCkb } from "./WalletParts";
import { AceMusicLink } from "../credits";

export interface ProvidersProps {
  entries: ProviderEntry[];
  kind: Kind;
  queueFull: ReadonlySet<string>;
  onChoose: (e: ProviderEntry) => void;
  onBack: () => void;
}

const REASON: Record<Exclude<Unavailable, null>, string> = {
  offline: "Offline",
  queue_full: "Queue full",
  kind: "", // depends on the kind asked for; see reasonText
  no_fiber: "Can't take Fiber payments",
};

function reasonText(why: Exclude<Unavailable, null>, kind: Kind): string {
  if (why === "kind") return kind === "song" ? "Instrumentals only" : "Songs only";
  return REASON[why];
}

function price(shannons: number): string {
  return Number.isSafeInteger(shannons) && shannons >= 0 ? formatCkb(BigInt(shannons)) : "—";
}

const CREDIT_ORDER = ["song", "instrumental", "lyrics"] as const;

/** "10 credits: song 3 · instrumental 2 · lyrics 1" — what one payment's allowance buys. */
export function creditTable(allowance: number, costs: Record<string, number>): string {
  const parts = CREDIT_ORDER.filter((k) => typeof costs[k] === "number").map((k) => `${k} ${costs[k]}`);
  return `${allowance} credits: ${parts.join(" · ")}`;
}

export function Providers({ entries, kind, queueFull, onChoose, onBack }: ProvidersProps) {
  return (
    <section className="screen" aria-labelledby="providers-title">
      <div className="screen-head">
        <p className="eyebrow">Step 3 of 5 · Provider</p>
        <h2 id="providers-title" className="title">Who renders your {kind === "song" ? "song" : "instrumental"}?</h2>
        <p className="body">Each provider runs its own GPU. You pay only the one you pick, and your payment is held until your song is ready. Each payment also buys credits for new versions.</p>
      </div>
      {entries.length === 0 && <div className="card empty" role="status"><p className="body">No providers are listed right now. Try again in a minute.</p></div>}
      <ul className="provider-list">
        {entries.map((e) => {
          const why = unavailable(e, kind, queueFull);
          const eta = formatEta(e.info.queueEtaS);
          return (
            <li key={e.url} className={`provider-card${why ? " is-disabled" : ""}`}>
              <div className="provider-main">
                <h3 className="provider-name">{e.info.name}</h3>
                <p className="provider-meta">
                  {e.info.kinds.map((k) => (k === "song" ? "Songs" : k === "instrumental" ? "Instrumentals" : k)).join(" · ")}
                  {eta && why === null ? ` · Queue ${eta}` : ""}
                </p>
                {e.info.kinds.includes("song") && (
                  <p className="provider-meta">
                    {e.info.songEngine === "ace" ? <>Songs made with <AceMusicLink /></> : "Songs made with YuE2"}
                  </p>
                )}
                <p className="provider-meta">{creditTable(e.info.allowance, e.info.costs)}</p>
                {why && <span className="badge">{reasonText(why, kind)}</span>}
              </div>
              <div className="provider-side">
                <span className="provider-price">{price(e.info.priceShannons)}</span>
                <button
                  type="button" className="btn btn-secondary btn-sm" disabled={why !== null}
                  aria-label={`Choose ${e.info.name}`} onClick={() => onChoose(e)}
                >
                  Choose
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="back-row"><button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>Back to the draft</button></div>
    </section>
  );
}
