// "Your songs": every request this browser paid for that is still open — in progress, or
// unlocked with credits left. Opening one re-unlocks it from the paying node (it persists its
// payments); K is never stored here. Remove closes a row, after a confirm, and only once its
// payment is final: a held payment still settles when the render finishes, listed or not.

import { useEffect, useMemo, useState } from "react";
import { ProviderClient, type RequestView } from "../api/provider";
import type { Job, ProviderEntry } from "../state/flow";
import { Hero } from "./Hero";

export interface ResumeProps {
  jobs: Job[];
  entries: ProviderEntry[];
  onOpen: (job: Job) => void;
  /** Close a row for good (this browser stops listing it). */
  onRemove: (job: Job) => void;
  onNewSong: () => void;
}

export type Status = { kind: "loading" } | { kind: "view"; view: RequestView } | { kind: "unknown" };

/** One line about a song, from the provider's view. Never echoes provider text. */
export function songStatus(s: Status): string {
  if (s.kind === "loading") return "Checking…";
  if (s.kind === "unknown") return "Status unavailable right now";
  const v = s.view;
  switch (v.state) {
    case "settled": return `Unlocked · ${v.creditsLeft} credits left`;
    case "invoiced": return "Waiting for payment";
    case "paid_held":
    case "rendering": return "Rendering";
    case "ready": return "Unlocking";
    case "cancelled":
    case "expired": return "Not rendered — your payment is being returned";
    default: return "In progress";
  }
}

/** Payment is final: taken (settled) or returned. Anything else may still take a held payment. */
const FINAL_STATES = new Set(["settled", "cancelled", "expired"]);

/** Whether a row may be removed. Unknown or unreadable states count as not final. */
export function canRemove(s: Status): boolean {
  return s.kind === "view" && FINAL_STATES.has(s.view.state);
}

function useStatuses(jobs: Job[]): Record<string, Status> {
  const [statuses, setStatuses] = useState<Record<string, Status>>({});
  const ids = useMemo(() => jobs.map((j) => `${j.providerUrl}|${j.requestId}`).join(","), [jobs]);
  useEffect(() => {
    const ac = new AbortController();
    for (const j of jobs) {
      new ProviderClient(j.providerUrl).getRequest(j.requestId, ac.signal).then(
        (view) => { if (!ac.signal.aborted) setStatuses((m) => ({ ...m, [j.requestId]: { kind: "view", view } })); },
        () => { if (!ac.signal.aborted) setStatuses((m) => ({ ...m, [j.requestId]: { kind: "unknown" } })); },
      );
    }
    return () => ac.abort();
  }, [ids]);
  return statuses;
}

export function Resume({ jobs, entries, onOpen, onRemove, onNewSong }: ResumeProps) {
  const statuses = useStatuses(jobs);
  const [confirming, setConfirming] = useState<string | null>(null);
  const nameOf = (url: string) => {
    const e = entries.find((x) => x.url === url);
    if (e) return e.info.name;
    try { return new URL(url).host; } catch { return "A provider"; }
  };
  return (
    <>
    <Hero compact><button type="button" className="btn btn-primary" onClick={onNewSong}>Start a new song</button></Hero>
    <section className="card screen" aria-labelledby="resume-title">
      <div className="songs-head">
        <h2 id="resume-title" className="title">Your songs</h2>
        <p className="eyebrow">Welcome back</p>
      </div>
      <p className="help">Paid for in this browser. Open one to play it or spend its credits on new versions.</p>
      <ul className="resume-list">
        {jobs.map((j) => (
          <li key={j.requestId}>
            <button type="button" className="resume-item" onClick={() => onOpen(j)}>
              <span className="track-disc" aria-hidden="true" />
              <span className="track-text">
                <span className="name">{j.title || `Song by ${nameOf(j.providerUrl)}`}</span>
                <span className="meta">{`${j.title ? `${nameOf(j.providerUrl)} · ` : ""}${songStatus(statuses[j.requestId] ?? { kind: "loading" })}`}</span>
              </span>
              <span className="track-go" aria-hidden="true">Open</span>
            </button>
            {!canRemove(statuses[j.requestId] ?? { kind: "loading" }) ? (
              statuses[j.requestId] === undefined ? null : (
                <p className="help">You can remove this once it is finished or refunded. Removing it now would not stop the payment: you would still pay for it when it finishes.</p>
              )
            ) : confirming === j.requestId ? (
              <div className="confirm" role="group" aria-label="Confirm remove">
                <p className="help">Remove this song from this browser? You won't be able to play it or use its remaining credits here again.</p>
                <div className="actions">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setConfirming(null); onRemove(j); }}>Yes, remove</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirming(null)}>Keep it</button>
                </div>
              </div>
            ) : (
              <button type="button" className="btn btn-ghost btn-sm track-remove" onClick={() => setConfirming(j.requestId)}>Remove</button>
            )}
          </li>
        ))}
      </ul>
    </section>
    </>
  );
}
