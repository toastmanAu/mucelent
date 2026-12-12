// Cover art for an unlocked song. Four previews are free; each one unlocks at full size with its
// own hold invoice, paid from the listener's node. The payment preimage K is the image's key.
//
// Money rules, checked before `pay` is ever called:
//   - our own node decodes the invoice: Fibt, the amount equals the provider's cover price (view,
//     /info and the invoice answer all agree), and its hash equals the hash the provider returned;
//   - a fresh read of the request view reports this cover invoiced under that same hash.
// After paying, the key comes from our node (waitPreimage) and `unlock` re-checks sha256(K) against
// the hash before decrypting. K lives only in local variables of one async call: never in state,
// storage or logs. A settled cover re-unlocks on mount from the node's stored payment.
//
// This card adds no poller: Job.tsx polls the request view and passes `covers` down; `onChanged`
// asks it for a refresh now.

import { useEffect, useRef, useState } from "react";
import {
  BrokerUnavailableError, CoverLimitError, CoversUnavailableError, FiberUnavailableError as ProviderFiberUnavailable,
  NotReadyError, NotSettledError, OpenLimitError, TooManyOpenError,
  type CoverInvoice, type CoverItem, type CoverSet, type ProviderClient,
} from "../api/provider";
import { PreimageMismatch, unlock } from "../crypto/unlock";
import {
  INVOICE_CURRENCY, InvoiceRejectedError, PaymentHashMismatchError, sleep,
  type InvoiceInfo, type ListenerNode, type PreimageResult,
} from "../fiber/ListenerNode";
import type { ProviderEntry } from "../state/flow";
import { useLifetime } from "./lifetime";
import { openErrorMessage, providerPeer } from "./walletMachine";
import { formatCkb, RecordLoader, Spinner } from "./WalletParts";

const KEY_RETRY_MS = 3_000;
/** After a send the node refused (not "already sent"), how long to wait for a payment to show up. */
export const SEND_DEADLINE_MS = 20_000;
const PREVIEW_ATTEMPTS = 3;

export interface CoverCardProps {
  provider: ProviderClient;
  node: ListenerNode;
  entry: ProviderEntry;
  requestId: string;
  covers: CoverSet | null;
  onChanged: () => void;
  sendDeadlineMs?: number;
}

/** What to do on "Try again": pay (a fresh or the same open invoice), or only fetch the key again. */
type Retry = "pay" | "key" | null;
type CoverStatus =
  | { kind: "busy"; step: string }
  | { kind: "error"; message: string; retry: Retry }
  | { kind: "unlocked"; src: string };

class Refused extends Error {
  constructor(message: string, readonly retry: Retry = "pay") { super(message); }
}
/** The provider's state moved on (e.g. the cover settled): refresh, no error, nothing stopped. */
class Stale extends Error {}

/**
 * The node's answer when this payment was already sent (e.g. "Payment session already exists"):
 * the key will come. Requires the word "already" and refuses any message with a negation, so a
 * refusal like "channel does not exist" gets the send deadline instead. The node's real
 * duplicate-send text has not been captured live; this is a guarded guess.
 */
const ALREADY_SENT = /^(?!.*\bnot\b).*\balready\b/i;

/** Null if our node's reading of the invoice is one to pay, else why not. */
export function checkCoverInvoice(inv: InvoiceInfo, quoted: CoverInvoice, viewPrice: bigint, advertised: bigint): string | null {
  if (inv.currency !== INVOICE_CURRENCY) return "The invoice is not for Fiber on CKB testnet. Not paying.";
  if (inv.paymentHash !== quoted.paymentHash) return "The invoice doesn't match this cover. Not paying.";
  const price = inv.amountShannons;
  if (price <= 0n || price !== quoted.amountShannons || price !== viewPrice || price !== advertised) {
    return "The invoice asks for a different amount than this provider's cover price. Not paying.";
  }
  return null;
}

function invoiceErrorMessage(e: unknown, name: string): Refused {
  if (e instanceof ProviderFiberUnavailable) return new Refused(`${name}'s Fiber node isn't answering, so it can't make the invoice. Try again shortly.`);
  if (e instanceof OpenLimitError) return new Refused(`You already have unpaid invoices open with ${name}. Pay one, or wait about 10 minutes for them to lapse.`);
  if (e instanceof TooManyOpenError) return new Refused(`${name} has too many unpaid invoices right now. Try again in a few minutes.`);
  if (e instanceof NotReadyError) return new Refused("This cover can't be unlocked right now. Try again in a moment.");
  return new Refused(`Couldn't get an invoice from ${name}. Try again.`);
}

function startErrorMessage(e: unknown, name: string): string {
  if (e instanceof CoverLimitError) return "You've made several cover sets this hour. Try again later.";
  if (e instanceof BrokerUnavailableError) return `${name}'s GPU isn't available right now. Try again in a few minutes.`;
  if (e instanceof NotSettledError) return "The provider is finalising your payment — try again in a few seconds.";
  return `Couldn't start the covers with ${name}. Try again.`;
}

export function CoverCard({ provider, node, entry, requestId, covers, onChanged, sendDeadlineMs = SEND_DEADLINE_MS }: CoverCardProps) {
  const name = entry.info.name;
  const { lifetime, toUrl } = useLifetime();
  const [previews, setPreviews] = useState<Record<number, string>>({});
  const [status, setStatus] = useState<Record<number, CoverStatus>>({});
  const [selected, setSelected] = useState<number | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const fetching = useRef(new Set<string>());
  const previewFailures = useRef(new Map<string, number>());
  const [previewFailed, setPreviewFailed] = useState<Record<number, true>>({});
  /** Covers with a payment, key wait or decrypt running in this tab. */
  const busy = useRef(new Set<number>());
  /** Settled covers whose automatic re-unlock failed: only "Try again" restarts them. */
  const stopped = useRef(new Set<number>());
  const changed = useRef(onChanged);
  changed.current = onChanged;

  const items = covers?.state === "ready" ? covers.items : [];
  const setOne = (i: number, s: CoverStatus) => {
    if (!lifetime.current.signal.aborted) setStatus((m) => ({ ...m, [i]: s }));
  };

  // Previews: fetched once each, shown as blob: URLs.
  useEffect(() => {
    const signal = lifetime.current.signal;
    for (const it of items) {
      const url = it.previewUrl;
      if (signal.aborted || previews[it.index] || fetching.current.has(url)) continue;
      if ((previewFailures.current.get(url) ?? 0) >= PREVIEW_ATTEMPTS) continue;
      fetching.current.add(url);
      provider.fetchBytes(url, signal).then(
        (b) => { const u = toUrl(b, "image/jpeg", signal); if (u) setPreviews((m) => ({ ...m, [it.index]: u })); },
        () => {
          fetching.current.delete(url);
          if (signal.aborted) return;
          const n = (previewFailures.current.get(url) ?? 0) + 1;
          previewFailures.current.set(url, n);
          if (n >= PREVIEW_ATTEMPTS) setPreviewFailed((m) => ({ ...m, [it.index]: true }));
        },
      );
    }
  }, [provider, items, previews, toUrl, lifetime]);

  /** The key from our own node. Unexpected local errors retry: the payment may still be live. */
  const waitKey = async (hash: string, signal: AbortSignal): Promise<PreimageResult> => {
    for (;;) {
      try {
        return await node.waitPreimage(hash, signal);
      } catch (e) {
        if (signal.aborted) throw e;
        await sleep(KEY_RETRY_MS, signal);
      }
    }
  };

  /**
   * Key -> blob -> decrypt (unlock checks sha256(K) == hash first) -> shown. `sendFailed`: the node
   * refused the send, so a payment may never exist; give up after the deadline with that error.
   */
  const openWithKey = async (i: number, hash: string, blobUrl: string, signal: AbortSignal, sendFailed?: string): Promise<void> => {
    setOne(i, { kind: "busy", step: "Waiting for the key" });
    let r: PreimageResult;
    if (sendFailed === undefined) {
      r = await waitKey(hash, signal);
    } else {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), sendDeadlineMs);
      try {
        r = await waitKey(hash, AbortSignal.any([signal, deadline.signal]));
      } catch (e) {
        if (!signal.aborted && deadline.signal.aborted) throw new Refused(sendFailed);
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
    if (r.status === "Failed") {
      changed.current();
      throw r.badPreimage
        ? new Refused("Your node reported a key that doesn't match this cover's payment. Contact the provider.", null)
        : new Refused("The payment didn't go through, so it came back to your channel. The cover is still locked.");
    }
    setOne(i, { kind: "busy", step: "Decrypting" });
    let plain: Uint8Array;
    try {
      plain = await unlock(r.preimage, hash, await provider.fetchBytes(blobUrl, signal));
    } catch (e) {
      if (signal.aborted) throw e;
      if (e instanceof PreimageMismatch) throw new Refused("Your node's key doesn't match this cover's payment. Not decrypting.", null);
      throw new Refused("Your key arrived, but the full image didn't download or decrypt.", "key");
    }
    const src = toUrl(plain, "image/png", signal);
    if (!src) return;
    setOne(i, { kind: "unlocked", src });
    changed.current();
  };

  /** Runs one cover's work at most once at a time; errors become that cover's status. */
  const run = async (i: number, work: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const signal = lifetime.current.signal;
    if (busy.current.has(i) || signal.aborted) return;
    busy.current.add(i);
    stopped.current.delete(i);
    let stale = false;
    try {
      await work(signal);
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof Stale) {
        stale = true;
        return;
      }
      stopped.current.add(i);
      setOne(i, e instanceof Refused
        ? { kind: "error", message: e.message, retry: e.retry }
        : { kind: "error", message: "Something went wrong unlocking this cover. Try again.", retry: "pay" });
    } finally {
      busy.current.delete(i);
      // Only now, with the cover free again, may the refreshed view start its re-unlock.
      if (stale) {
        setStatus((m) => { const { [i]: _gone, ...rest } = m; return rest; });
        changed.current();
      }
    }
  };

  const payFor = (i: number) => run(i, async (signal) => {
    if (!covers) return;
    const price = covers.priceShannons;
    const peer = providerPeer(entry.info);
    if (!peer) throw new Refused(`${name} can't take Fiber payments right now.`);
    setOne(i, { kind: "busy", step: "Getting the invoice" });
    let quoted: CoverInvoice;
    try {
      quoted = await provider.coverInvoice(requestId, i, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      if (e instanceof NotReadyError) throw new Stale();
      throw invoiceErrorMessage(e, name);
    }
    setOne(i, { kind: "busy", step: "Checking the invoice" });
    let decoded: InvoiceInfo;
    try {
      decoded = await node.inspectInvoice(quoted.invoice);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new Refused("Your node couldn't read the invoice. Not paying.");
    }
    const refusal = checkCoverInvoice(decoded, quoted, price, entry.info.coverPriceShannons);
    if (refusal) throw new Refused(refusal);
    // The provider's own view must agree that this cover is invoiced under this hash.
    let item: CoverItem | undefined;
    try {
      item = (await provider.getRequest(requestId, signal)).covers?.items.find((x) => x.index === i);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new Refused(`Couldn't confirm the invoice with ${name}. Not paying.`);
    }
    changed.current();
    if (item?.state !== "invoiced" || item.paymentHash !== quoted.paymentHash || !item.blobUrl) {
      throw new Refused("The invoice doesn't match this cover. Not paying.");
    }
    setOne(i, { kind: "busy", step: `Connecting to ${name}` });
    try {
      await node.openChannel(peer.pubkey, node.peerAddress(peer), undefined, signal, price);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new Refused(openErrorMessage(e, name));
    }
    setOne(i, { kind: "busy", step: "Sending your payment" });
    let sendFailed: string | undefined;
    try {
      await node.pay(quoted.invoice, quoted.paymentHash);
    } catch (e) {
      if (e instanceof PaymentHashMismatchError && !e.sent) throw new Refused("The invoice doesn't match this cover. Not paying.");
      if (e instanceof InvoiceRejectedError) throw new Refused("This invoice isn't one Mucelent pays. Not paying.");
      // Already paid or in flight: the key will come. Anything else may also have gone out, so
      // wait for it, but only until the deadline (re-sending the same invoice is safe).
      const msg = e instanceof Error ? e.message : String(e);
      if (!ALREADY_SENT.test(msg)) sendFailed = `Your node couldn't send the payment: ${msg.slice(0, 300)}`;
    }
    await openWithKey(i, quoted.paymentHash, item.blobUrl, signal, sendFailed);
  });

  const reopen = (it: CoverItem) => {
    if (it.paymentHash === null || it.blobUrl === null) return;
    const { paymentHash, blobUrl } = it;
    void run(it.index, (signal) => openWithKey(it.index, paymentHash, blobUrl, signal));
  };

  // A settled cover re-unlocks from our node's stored payment: no new payment.
  useEffect(() => {
    for (const it of items) {
      if (it.state !== "settled" || status[it.index]?.kind === "unlocked") continue;
      if (busy.current.has(it.index) || stopped.current.has(it.index)) continue;
      reopen(it);
    }
  });

  // Show a settled cover by default.
  useEffect(() => {
    if (selected !== null) return;
    const settled = items.find((x) => x.state === "settled");
    if (settled) setSelected(settled.index);
  }, [items, selected]);

  const start = async () => {
    const signal = lifetime.current.signal;
    if (starting) return;
    setStarting(true);
    setStartError(null);
    try {
      await provider.startCovers(requestId, signal);
      changed.current();
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof CoversUnavailableError) changed.current();
      else setStartError(startErrorMessage(e, name));
    } finally {
      if (!signal.aborted) setStarting(false);
    }
  };

  if (covers === null) return null;
  return (
    <section className="card covers" aria-labelledby="cover-title">
      <h3 id="cover-title" className="subtitle">Cover art</h3>
      {startError && <p className="error-text" role="alert">{startError}</p>}
      {covers.state === "none" && (
        <>
          <p className="body">Four cover previews for this song, free. Unlock the one you like at full size.</p>
          <div className="actions">
            <button type="button" className="btn btn-secondary" disabled={starting} onClick={() => void start()}>Create cover art</button>
          </div>
        </>
      )}
      {covers.state === "making" && (<><RecordLoader /><p className="body status loader-caption">Making four covers…</p></>)}
      {covers.state === "failed" && (
        <>
          <p className="body">The covers didn't come out. You can try once more.</p>
          <div className="actions">
            <button type="button" className="btn btn-secondary" disabled={starting} onClick={() => void start()}>Try again</button>
          </div>
        </>
      )}
      {covers.state === "unavailable" && <p className="body">Cover art isn't available for this song.</p>}
      {covers.state === "ready" && (
        <>
          <p className="body">Pick one to unlock at full size</p>
          <div className="cover-grid">
            {items.map((it) => (
              <CoverOption
                key={it.index} item={it} src={previews[it.index] ?? null} selected={selected === it.index}
                unlocked={status[it.index]?.kind === "unlocked"} failed={previewFailed[it.index] === true} onSelect={() => setSelected(it.index)}
              />
            ))}
          </div>
          {selected !== null && items.some((x) => x.index === selected) && (
            <Selected
              index={selected} item={items.find((x) => x.index === selected)!} status={status[selected] ?? null}
              price={formatCkb(covers.priceShannons)} onPay={() => void payFor(selected)}
              onRetryKey={() => reopen(items.find((x) => x.index === selected)!)}
            />
          )}
        </>
      )}
    </section>
  );
}

function CoverOption(p: { item: CoverItem; src: string | null; selected: boolean; unlocked: boolean; failed: boolean; onSelect: () => void }) {
  const label = `Cover option ${p.item.index + 1}`;
  return (
    <button
      type="button" className={`cover-option${p.selected ? " is-selected" : ""}`} aria-pressed={p.selected}
      aria-label={label} onClick={p.onSelect}
    >
      {p.src ? <img src={p.src} alt={label} />
        : p.failed ? <span className="help">Preview unavailable</span>
        : <span className="help status"><Spinner />Loading…</span>}
      {(p.selected || p.unlocked) && (
        <span className="cover-tags">
          {p.selected && <span className="cover-tag">Selected</span>}
          {p.unlocked && <span className="cover-tag">Unlocked</span>}
        </span>
      )}
    </button>
  );
}

function Selected(p: {
  index: number; item: CoverItem; status: CoverStatus | null; price: string; onPay: () => void; onRetryKey: () => void;
}) {
  const s = p.status;
  if (s?.kind === "unlocked") {
    return (
      <div className="cover-full-block">
        <p className="eyebrow">Unlocked</p>
        <img className="cover-full" src={s.src} alt="Cover art, full size" />
        <div className="actions">
          <a className="btn btn-primary" href={s.src} download={`mucelent-cover-${p.index + 1}.png`}>Download</a>
        </div>
      </div>
    );
  }
  if (s?.kind === "error") {
    const retry = s.retry === "key" || (s.retry === "pay" && p.item.state === "settled") ? p.onRetryKey : s.retry === "pay" ? p.onPay : null;
    return (
      <>
        <p className="error-text" role="alert">{s.message}</p>
        {retry && <div className="actions"><button type="button" className="btn btn-primary" onClick={retry}>Try again</button></div>}
      </>
    );
  }
  if (p.item.state === "settled") {
    return <p className="body status"><Spinner />{s?.kind === "busy" ? `${s.step}…` : "Unlocking with your key…"}</p>;
  }
  return (
    <>
      {s?.kind === "busy" && <p className="body status"><Spinner />{s.step}…</p>}
      {p.item.state === "invoiced" && s?.kind !== "busy" && (
        <p className="help">An invoice for this cover is already open. Unlocking picks up the same invoice.</p>
      )}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={s?.kind === "busy"} onClick={p.onPay}>
          {`Unlock full size · ${p.price}`}
        </button>
      </div>
    </>
  );
}
