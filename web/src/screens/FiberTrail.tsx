// The Fiber side of a purchase, made visible: a hold invoice is paid (held), the encrypted song is
// delivered, and the provider settles, which reveals the preimage that is the song's key.
// It shows the payment hash only. The preimage is never passed in, so it can never be drawn.

import type { Phase } from "../state/flow";
import "./FiberTrail.css";

export type FiberStage = "invoice" | "sending" | "held" | "delivered" | "settled" | "returned";

const STEPS = ["Held", "Delivered", "Settled"] as const;
type StepState = "todo" | "active" | "done" | "returned";

const STATES: Record<FiberStage, readonly [StepState, StepState, StepState]> = {
  invoice: ["todo", "todo", "todo"],
  sending: ["active", "todo", "todo"],
  held: ["done", "active", "todo"],
  delivered: ["done", "done", "active"],
  settled: ["done", "done", "done"],
  returned: ["returned", "todo", "todo"],
};

function caption(stage: FiberStage, name: string): string {
  switch (stage) {
    case "invoice": return "A hold invoice, checked by your own node. Paying it locks the amount without handing it over.";
    case "sending": return `Your payment is on its way to ${name} through your channel.`;
    case "held": return `Locked in the channel: ${name} can't take it until your song exists, and it returns to you if the render fails.`;
    case "delivered": return `Your song is delivered, still encrypted. When ${name} takes the payment, that reveals the key.`;
    case "settled": return `${name} took the payment, which revealed its secret to your node. That key decrypted your song.`;
    case "returned": return "The hold was released: the payment is back in your channel.";
  }
}

/** The stage a paid job is at, or null where the trail would say nothing true (cancelled, bad key). */
export function fiberStage(phase: Phase): FiberStage | null {
  switch (phase) {
    case "awaiting_payment": return "sending";
    case "rendering": return "held";
    case "preview": return "delivered";
    case "unlocked": return "settled";
    case "refunded": return "returned";
    default: return null;
  }
}

export function shortHash(hash: string): string {
  const hex = hash.startsWith("0x") ? hash.slice(2) : hash;
  return hex.length <= 16 ? hex : `${hex.slice(0, 8)}…${hex.slice(-6)}`;
}

export interface FiberTrailProps {
  stage: FiberStage;
  paymentHash: string;
  /** The provider's name, for the caption. */
  name: string;
}

export function FiberTrail({ stage, paymentHash, name }: FiberTrailProps) {
  const states = STATES[stage];
  return (
    <aside className="fiber-trail" aria-label="Fiber payment">
      <div className="fiber-head">
        <span className="fiber-mark" aria-hidden="true" />
        <span className="fiber-name">Fiber payment</span>
        <span className="fiber-hash">
          <span className="fiber-hash-label">payment hash</span>
          <code title={paymentHash}>{shortHash(paymentHash)}</code>
        </span>
      </div>
      <ol className="fiber-steps">
        {STEPS.map((label, i) => (
          <li key={label} data-state={states[i]} aria-current={states[i] === "active" ? "step" : undefined}>{label}</li>
        ))}
      </ol>
      <p className="fiber-caption" aria-live="polite">{caption(stage, name)}</p>
    </aside>
  );
}
