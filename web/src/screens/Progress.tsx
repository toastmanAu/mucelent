// Render progress for a paid request: queue position and ETA; or how it ended if it failed.

import type { RequestView } from "../api/provider";
import { formatEta, type Phase } from "../state/flow";
import { FiberTrail, fiberStage } from "./FiberTrail";
import { RecordLoader, Spinner } from "./WalletParts";

export interface ProgressProps {
  name: string;
  phase: Phase;
  view: RequestView | null;
  viewLost: boolean;
  /** The hold invoice's payment hash, shown in the Fiber trail. */
  paymentHash: string;
  onNewSong: () => void;
  onDismiss: () => void;
}

export function Progress({ name, phase, view, viewLost, paymentHash, onNewSong, onDismiss }: ProgressProps) {
  const stage = fiberStage(phase);
  const trail = stage && <FiberTrail stage={stage} paymentHash={paymentHash} name={name} />;
  if (phase === "refunded") {
    return (
      <section className="card screen" aria-labelledby="progress-title">
        <p className="eyebrow">Your song · <span className="eyebrow-name">{name}</span></p>
        <h2 id="progress-title" className="title">Render failed — your payment was returned</h2>
        <p className="body">{name} couldn't finish the render, so it released the held payment back to your channel. Nothing was charged.</p>
        {trail}
        <div className="actions"><button type="button" className="btn btn-primary" onClick={onNewSong}>Start a new song</button></div>
      </section>
    );
  }
  if (phase === "bad_key") {
    return (
      <section className="card screen" aria-labelledby="progress-title">
        <p className="eyebrow">Your song · <span className="eyebrow-name">{name}</span></p>
        <h2 id="progress-title" className="title">The provider's key didn't match your payment</h2>
        <p className="body error-text" role="alert">The provider's key didn't match your payment — contact the provider.</p>
        <p className="help">Your node reported the payment as complete, but with a key that can't be checked against it, so the song can't be unlocked here.</p>
        <div className="actions"><button type="button" className="btn btn-ghost" onClick={onNewSong}>Start a new song</button></div>
      </section>
    );
  }
  if (phase === "cancelled") {
    return (
      <section className="card screen" aria-labelledby="progress-title">
        <p className="eyebrow">Your song · <span className="eyebrow-name">{name}</span></p>
        <h2 id="progress-title" className="title">This request was cancelled</h2>
        <p className="body status"><Spinner />Waiting for your node to confirm the payment came back.</p>
        <p className="help">If you never paid this invoice, there is nothing to return and you can dismiss it.</p>
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={onNewSong}>Start a new song</button>
          <button type="button" className="btn btn-ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      </section>
    );
  }

  const eta = formatEta(view?.etaS ?? null);
  const position = view?.queuePosition ?? null;
  const waitingPay = phase === "awaiting_payment";
  return (
    <section className="card screen" aria-labelledby="progress-title">
      <p className="eyebrow">Your song · <span className="eyebrow-name">{name}</span></p>
      <h2 id="progress-title" className="title">{waitingPay ? "Waiting for your payment to arrive" : "Rendering your song"}</h2>
      <RecordLoader />
      <div className="progress-stats">
        <div className="stat">
          <span className="stat-label">Queue</span>
          <span className="stat-value">{position !== null ? `Queue position ${position}` : waitingPay ? "Not yet" : "Working"}</span>
        </div>
        <div className="stat">
          <span className="stat-label">Ready in</span>
          <span className="stat-value">{eta ?? "—"}</span>
        </div>
      </div>
      {trail}
      <p className="help">You can close this page: Mucelent picks this song up again when you come back.</p>
      {viewLost && <p className="body warn">{name} no longer knows this request. Your node is still watching the payment.</p>}
      <div className="actions"><button type="button" className="btn btn-ghost" onClick={onNewSong}>Start another song</button></div>
    </section>
  );
}
