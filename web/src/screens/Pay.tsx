// Step 5: pay the hold invoice. The order matters for money and for resume (controller ruling 1):
//   on arrival: 1. createRequest  2. inspectInvoice with OUR node, refuse any amount mismatch
//   on "Pay":   3. RequestsDb.save (before paying, so a reload resumes)  4. openChannel (reconnects
//               the peer after a reload)  5. pay(invoice, payment_hash)  6. on to Progress.
// A failure that provably happened before anything was sent closes the saved row (markDone), so
// it is never resumed; "Try again" then gets a fresh invoice. An ambiguous pay error keeps the
// row open and goes on to Progress, because the payment may be in flight.

import { useEffect, useRef, useState } from "react";
import {
  BrokerUnavailableError, FiberUnavailableError as ProviderFiberUnavailable, ProviderClient, QueueFullError,
  OpenLimitError, TooManyOpenError, TextTooLongError, UnsupportedKindError, type CreateRequestInput, type CreatedRequest,
} from "../api/provider";
import { InvoiceRejectedError, PaymentHashMismatchError, type ListenerNode } from "../fiber/ListenerNode";
import { checkInvoice, songTitle, type Job, type ProviderEntry } from "../state/flow";
import type { PaidVia, RequestsDb } from "../state/requests";
import { providerPeer, openErrorMessage } from "./walletMachine";
import { FiberTrail } from "./FiberTrail";
import { formatCkb, Spinner } from "./WalletParts";

export interface PayProps {
  entry: ProviderEntry;
  node: ListenerNode;
  /** Which node `node` is, and the BYO URL (never a token), stored with the request for resume. */
  paidVia: PaidVia;
  byoUrl: string | null;
  db: RequestsDb | null;
  request: CreateRequestInput;
  onPaid: (job: Job) => void;
  onQueueFull: (providerUrl: string) => void;
  onBack: () => void;
}

type Prepared =
  | { ok: true; created: CreatedRequest; amount: bigint }
  | { ok: false; message: string; queueFull: boolean };

type PayState =
  | { kind: "preparing" }
  | { kind: "ready"; created: CreatedRequest; amount: bigint }
  | { kind: "refused"; message: string; queueFull: boolean }
  | { kind: "paying"; created: CreatedRequest; amount: bigint; step: string };

export function createErrorMessage(e: unknown, name: string): Prepared {
  if (e instanceof QueueFullError) return { ok: false, queueFull: true, message: `${name}'s queue is full right now. Pick another provider.` };
  if (e instanceof OpenLimitError) return { ok: false, queueFull: false, message: `You already have unpaid invoices open with ${name}. Pay one, or wait about 10 minutes for them to lapse.` };
  if (e instanceof TooManyOpenError) return { ok: false, queueFull: false, message: `${name} has too many unpaid requests right now. Try again in a few minutes.` };
  if (e instanceof ProviderFiberUnavailable) return { ok: false, queueFull: false, message: `${name}'s Fiber node isn't answering, so it can't make an invoice. Try again or pick another provider.` };
  if (e instanceof BrokerUnavailableError) return { ok: false, queueFull: false, message: `${name}'s GPU isn't available right now. Pick another provider.` };
  if (e instanceof TextTooLongError) return { ok: false, queueFull: false, message: `${name}'s song model takes at most ${e.maxChars.toLocaleString("en-US")} characters of style and lyrics. Shorten the lyrics, or pick another provider.` };
  if (e instanceof UnsupportedKindError) return { ok: false, queueFull: false, message: `${name} doesn't make that kind of track.` };
  return { ok: false, queueFull: false, message: `Couldn't get an invoice from ${name}. Try again.` };
}

/** Steps 1-2: an invoice the listener's own node has checked. Nothing is paid here. */
async function prepare(entry: ProviderEntry, node: ListenerNode, request: CreateRequestInput): Promise<Prepared> {
  let created: CreatedRequest;
  try {
    created = await new ProviderClient(entry.url).createRequest(request);
  } catch (e) {
    return createErrorMessage(e, entry.info.name);
  }
  try {
    const inv = await node.inspectInvoice(created.invoiceAddress);
    const check = checkInvoice(inv, created.amountShannons, entry.info.priceShannons, created.paymentHash);
    return check.ok ? { ok: true, created, amount: check.amount } : { ok: false, queueFull: false, message: check.message };
  } catch {
    return { ok: false, queueFull: false, message: "Your node couldn't read the invoice. Not paying." };
  }
}

export function Pay({ entry, node, paidVia, byoUrl, db, request, onPaid, onQueueFull, onBack }: PayProps) {
  const [state, setState] = useState<PayState>({ kind: "preparing" });
  const [attempt, setAttempt] = useState(0);
  // One createRequest per attempt, even when StrictMode runs the effect twice.
  const prepared = useRef<{ attempt: number; promise: Promise<Prepared> } | null>(null);
  // One pay sequence at a time: a double click or a re-render can never start a second one.
  const paying = useRef(false);
  // The row saved for this attempt that has not (provably) been sent yet.
  const unsent = useRef<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const name = entry.info.name;

  useEffect(() => {
    lifetime.current = new AbortController();
    return () => lifetime.current?.abort();
  }, []);

  useEffect(() => {
    let live = true;
    if (prepared.current?.attempt !== attempt) prepared.current = { attempt, promise: prepare(entry, node, request) };
    void prepared.current.promise.then((p) => {
      if (!live) return;
      // Only the preparing state may become ready/refused: never resurrect the button mid-payment.
      setState((s) => (s.kind !== "preparing" ? s
        : p.ok ? { kind: "ready", created: p.created, amount: p.amount } : { kind: "refused", message: p.message, queueFull: p.queueFull }));
    });
    return () => { live = false; };
  }, [attempt, entry, node, request]);

  /** Closes the row of a payment that provably was never sent. */
  const closeUnsent = async () => {
    const id = unsent.current;
    unsent.current = null;
    if (id !== null) await db?.markDone(id).catch(() => {});
  };

  const pay = async () => {
    if (paying.current || state.kind !== "ready") return;
    paying.current = true;
    const { created, amount } = state;
    const title = songTitle(request.idea);
    const signal = lifetime.current?.signal;
    const at = (step: string) => { if (!signal?.aborted) setState({ kind: "paying", created, amount, step }); };
    const refuse = async (message: string) => {
      await closeUnsent();
      if (!signal?.aborted) setState({ kind: "refused", message, queueFull: false });
    };
    try {
      const peer = providerPeer(entry.info);
      if (!peer) return await refuse(`${name} can't take Fiber payments right now.`);
      at("Saving your request");
      try {
        if (!db) throw new Error("storage");
        await db.save({
          providerUrl: entry.url, requestId: created.id, paymentHash: created.paymentHash,
          invoice: created.invoiceAddress, createdAt: Date.now(), paidVia, byoUrl: paidVia === "byo" ? byoUrl : null,
          title,
        });
        unsent.current = created.id;
      } catch {
        return await refuse("Couldn't save the request in this browser, so a reload couldn't find it. Not paying.");
      }
      try {
        at(`Connecting to ${name}`);
        await node.openChannel(peer.pubkey, node.peerAddress(peer), undefined, signal, amount);
      } catch (e) {
        return await refuse(signal?.aborted ? "Stopped before paying." : openErrorMessage(e, name));
      }
      try {
        at("Sending your payment");
        await node.pay(created.invoiceAddress, created.paymentHash);
      } catch (e) {
        if (e instanceof PaymentHashMismatchError && !e.sent) return await refuse("The invoice doesn't match this request. Not paying.");
        if (e instanceof InvoiceRejectedError) return await refuse("This invoice isn't one Mucelent pays. Not paying.");
        // Anything else: the payment may be on its way. Watch it rather than offer a second payment.
      }
      unsent.current = null;
      if (!signal?.aborted) onPaid({ providerUrl: entry.url, requestId: created.id, paymentHash: created.paymentHash, paidVia, byoUrl: paidVia === "byo" ? byoUrl : null, ...(title ? { title } : {}) });
    } finally {
      paying.current = false;
    }
  };

  const back = () => {
    if (paying.current) return;
    void closeUnsent();
    onBack();
  };

  const amountText = state.kind === "ready" || state.kind === "paying" ? formatCkb(state.amount) : null;

  return (
    <section className="card screen pay" aria-labelledby="pay-title">
      <p className="eyebrow">Step 5 of 5 · Pay <span className="eyebrow-name">{name}</span></p>
      <h2 id="pay-title" className="title">Pay for your song</h2>
      {state.kind === "preparing" && <p className="body status"><Spinner />Getting an invoice from {name}…</p>}
      {state.kind === "refused" && (
        <>
          <p className="error-text" role="alert">{state.message}</p>
          <div className="actions">
            {state.queueFull
              ? <button type="button" className="btn btn-primary" onClick={() => onQueueFull(entry.url)}>Pick another provider</button>
              : (
                <>
                  <button type="button" className="btn btn-primary" onClick={() => { setState({ kind: "preparing" }); setAttempt((a) => a + 1); }}>Try again</button>
                  <button type="button" className="btn btn-ghost" onClick={back}>Pick another provider</button>
                </>
              )}
          </div>
        </>
      )}
      {amountText && (state.kind === "ready" || state.kind === "paying") && (
        <>
          <div className="amount-block">
            <span className="label">Amount, as read by your own node</span>
            <span className="amount" data-testid="pay-amount">{amountText}</span>
          </div>
          <div className="held">
            <p className="held-title">Your payment is held until your song is ready</p>
            <p className="help">If the render fails, the payment returns to your channel. The key to your song is released only when {name} takes the payment.</p>
          </div>
          <FiberTrail stage={state.kind === "paying" ? "sending" : "invoice"} paymentHash={state.created.paymentHash} name={name} />
          {state.kind === "paying"
            ? <p className="body status"><Spinner />{state.step}…</p>
            : (
              <div className="actions">
                <button type="button" className="btn btn-primary btn-lg" onClick={() => void pay()}>{`Pay ${amountText}`}</button>
                <button type="button" className="btn btn-ghost" onClick={back}>Back</button>
              </div>
            )}
        </>
      )}
    </section>
  );
}
