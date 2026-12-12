// Wallet screen: gets the listener from "empty in-browser node" to "open channel to this
// provider", or lets them bring their own fnn. The flow itself is the pure reducer in
// walletMachine.ts; this file runs the side effects for the current state and renders it.
//
// Privacy: the node key is only ever handed to a Blob for download, never rendered or logged.
// The BYO token lives in component state and in the RpcNode, never in storage.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ProviderInfo } from "../api/provider";
import { FAUCET_URL, requestTopup, TOPUP_CKB } from "../api/topup";
import { DEFAULT_FUNDING_SHANNONS, InsufficientFundsError, sleep, type ListenerNode } from "../fiber/ListenerNode";
import { RpcNode } from "../fiber/RpcNode";
import {
  FUNDS_POLL_MS,
  initialWalletState,
  openErrorMessage,
  providerPeer,
  walletReducer,
  type WalletEvent,
  type WalletState,
} from "./walletMachine";
import { AddressRow, ByoPanel, FaucetLink, formatCkb, KeyNotice, RecordLoader, Spinner, TxLink } from "./WalletParts";
import "./Wallet.css";

export const KEY_NOTICE_STORAGE_KEY = "mucelent.keyNoticeDismissed";
export const BYO_STORAGE_KEY = "mucelent.byoNode";

export interface WalletProps {
  provider: ProviderInfo;
  /** The in-browser node (BrowserNode in the app, FakeNode in tests). */
  node: ListenerNode;
  /** Called once the active node has a ready channel that covers the price. */
  onReady: (node: ListenerNode) => void;
  /** Builds a bring-your-own node; defaults to RpcNode. */
  createRpcNode?: (url: string, token?: string) => ListenerNode;
  /** fetch for POST /api/topup (tests). */
  topupFetch?: typeof fetch;
}

interface ActiveNode { node: ListenerNode; byoUrl: string | null; restored: boolean }

const defaultRpc = (url: string, token?: string): ListenerNode => new RpcNode(url, { token });

function readByoUrl(): string | null {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(BYO_STORAGE_KEY) ?? "null");
    if (typeof v === "object" && v !== null && typeof (v as { url?: unknown }).url === "string") return (v as { url: string }).url;
  } catch { /* unreadable: ignore */ }
  return null;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message.slice(0, 300) : "unknown error";
}

/** The node to start with: a saved BYO URL (tried without a token), else the browser node. */
function initialActive(browser: ListenerNode, create: (url: string, token?: string) => ListenerNode): ActiveNode {
  const url = readByoUrl();
  if (url !== null) {
    try {
      return { node: create(url), byoUrl: url, restored: true };
    } catch { /* invalid saved URL: fall through */ }
  }
  return { node: browser, byoUrl: null, restored: false };
}

function downloadKey(key: string): void {
  const href = URL.createObjectURL(new Blob([key + "\n"], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = href;
  a.download = "mucelent-key.txt";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Give the browser a moment to start the download before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export function Wallet({ provider, node: browserNode, onReady, createRpcNode = defaultRpc, topupFetch }: WalletProps) {
  const peer = useMemo(() => providerPeer(provider), [provider]);
  const price = BigInt(Math.max(0, Math.trunc(provider.priceShannons)));

  const [active, setActive] = useState<ActiveNode>(() => initialActive(browserNode, createRpcNode));
  const [state, dispatch] = useReducer(walletReducer, initialWalletState);
  const [now, setNow] = useState(() => Date.now());

  const [noticeOpen, setNoticeOpen] = useState(() => localStorage.getItem(KEY_NOTICE_STORAGE_KEY) === null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [byoOn, setByoOn] = useState(() => active.byoUrl !== null);
  const [byoUrl, setByoUrl] = useState(() => active.byoUrl ?? "");
  const [byoToken, setByoToken] = useState("");
  const [byoBusy, setByoBusy] = useState(false);
  const [byoError, setByoError] = useState<string | null>(null);

  const node = active.node;
  // Aborted on unmount: stops click-started work (top-up, BYO connect) from dispatching late.
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    lifetime.current = new AbortController();
    return () => lifetime.current?.abort();
  }, []);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const readyFor = useRef<ListenerNode | null>(null);

  const swapNode = useCallback((next: ActiveNode) => {
    setActive(next);
    dispatch({ type: "node_changed" });
  }, []);

  // Side effects for the current state. Every state change aborts the previous state's work.
  useEffect(() => {
    if (!peer) return;
    const ac = new AbortController();
    const { signal } = ac;
    const send = (e: WalletEvent) => { if (!signal.aborted) dispatch(e); };
    switch (state.kind) {
      case "starting":
        void (async () => {
          try {
            await node.start();
            const [address, balance, channels] = await Promise.all([node.ckbAddress(), node.onchainBalance(), node.channelsTo(peer.pubkey)]);
            send({ type: "started", address, balance, channels, priceShannons: price, now: Date.now() });
          } catch (e) {
            if (signal.aborted) return;
            if (active.restored) {
              // A saved BYO node (its token is not saved) did not answer: fall back to the browser node.
              setByoError(`Couldn't use your saved node (${errorText(e)}). Using the in-browser node; reconnect below.`);
              swapNode({ node: browserNode, byoUrl: null, restored: false });
              return;
            }
            send({ type: "start_failed", message: openErrorMessage(e, provider.name) });
          }
        })();
        break;
      case "waiting_for_funds":
        void (async () => {
          for (;;) {
            try {
              await sleep(FUNDS_POLL_MS, signal);
            } catch {
              return; // aborted
            }
            const balance = await node.onchainBalance().catch(() => null);
            send({ type: "funds_poll", balance, now: Date.now() });
          }
        })();
        break;
      case "opening_channel": {
        setNow(Date.now());
        const tick = setInterval(() => setNow(Date.now()), 1_000);
        signal.addEventListener("abort", () => clearInterval(tick), { once: true });
        node.openChannel(peer.pubkey, node.peerAddress(peer), DEFAULT_FUNDING_SHANNONS, signal, price).then(
          () => send({ type: "opened" }),
          (e: unknown) => send({
            type: "open_failed",
            insufficientHave: e instanceof InsufficientFundsError ? e.have : null,
            message: openErrorMessage(e, provider.name),
          }),
        );
        break;
      }
      case "ready":
        if (readyFor.current !== node) {
          readyFor.current = node;
          onReadyRef.current(node);
        }
        break;
      default:
        break;
    }
    return () => ac.abort();
    // `state` identity changes on every transition; that is what restarts the work.
  }, [state, node, peer, price, provider.name, active.restored, browserNode, swapNode]);

  const topUp = useCallback(async () => {
    if (state.kind !== "needs_funds") return;
    const address = state.address;
    const signal = lifetime.current?.signal;
    dispatch({ type: "topup" });
    let pubkey: string;
    try {
      pubkey = await node.nodePubkey();
    } catch {
      if (!signal?.aborted) dispatch({ type: "topup_failed", kind: "unavailable", faucetUrl: FAUCET_URL, now: Date.now() });
      return;
    }
    try {
      const r = await requestTopup(address, pubkey, { fetch: topupFetch, signal });
      if (signal?.aborted) return;
      dispatch(r.ok
        ? { type: "topup_sent", txHash: r.txHash, now: Date.now() }
        : { type: "topup_failed", kind: r.kind, faucetUrl: r.faucetUrl, now: Date.now() });
    } catch {
      /* aborted by unmount */
    }
  }, [state, node, topupFetch]);

  const exportKey = useCallback(async () => {
    setExportError(null);
    try {
      downloadKey(await browserNode.exportKey());
    } catch {
      setExportError("Couldn't export the key from this browser.");
    }
  }, [browserNode]);

  const dismissNotice = () => {
    localStorage.setItem(KEY_NOTICE_STORAGE_KEY, "1");
    setNoticeOpen(false);
  };

  const toggleByo = (on: boolean) => {
    setByoOn(on);
    setByoError(null);
    if (!on) {
      setByoToken("");
      localStorage.removeItem(BYO_STORAGE_KEY);
      if (active.byoUrl !== null) swapNode({ node: browserNode, byoUrl: null, restored: false });
    }
  };

  const connectByo = async () => {
    if (state.kind === "opening_channel" || state.kind === "topping_up") return;
    setByoError(null);
    const url = byoUrl.trim();
    let candidate: ListenerNode;
    try {
      candidate = createRpcNode(url, byoToken || undefined);
    } catch (e) {
      setByoError(errorText(e));
      return;
    }
    setByoBusy(true);
    const signal = lifetime.current?.signal;
    try {
      await candidate.start(); // RpcNode checks the node is on CKB testnet here
      if (signal?.aborted) return;
      localStorage.setItem(BYO_STORAGE_KEY, JSON.stringify({ url }));
      setByoToken("");
      swapNode({ node: candidate, byoUrl: candidate instanceof RpcNode ? candidate.url : url, restored: false });
    } catch (e) {
      if (!signal?.aborted) setByoError(`Couldn't use that node: ${errorText(e)}`);
    } finally {
      if (!signal?.aborted) setByoBusy(false);
    }
  };

  const isBrowser = active.byoUrl === null;
  // Swapping nodes mid-open or mid-top-up would strand that step on the old node.

  return (
    <section className="wallet" aria-labelledby="wallet-title">
      {noticeOpen && isBrowser && <KeyNotice onExport={() => void exportKey()} onDismiss={dismissNotice} exportError={exportError} />}
      <div className="card">
        <p className="eyebrow">Wallet · paying <span className="eyebrow-name">{provider.name}</span></p>
        {peer
          ? <StateView state={state} provider={provider} price={price} now={now} onEvent={dispatch} onTopUp={() => void topUp()} />
          : (
            <>
              <h2 id="wallet-title" className="title">This provider can't be paid</h2>
              <p className="body">{provider.name} can't take Fiber payments right now (it has no public Fiber node). Pick another provider.</p>
            </>
          )}
      </div>
      <ByoPanel
        enabled={byoOn} activeUrl={active.byoUrl} url={byoUrl} token={byoToken} busy={byoBusy} error={byoError}
        locked={state.kind === "opening_channel" || state.kind === "topping_up"}
        onToggle={toggleByo} onUrl={setByoUrl} onToken={setByoToken} onConnect={() => void connectByo()}
      />
    </section>
  );
}

interface StateViewProps {
  state: WalletState;
  provider: ProviderInfo;
  price: bigint;
  now: number;
  onEvent: (e: WalletEvent) => void;
  onTopUp: () => void;
}

function Title({ children }: { children: string }) {
  return <h2 id="wallet-title" className="title">{children}</h2>;
}

function StateView({ state, provider, price, now, onEvent, onTopUp }: StateViewProps) {
  const name = provider.name;
  const primary = (label: string, onClick: () => void) => (
    <div className="actions"><button type="button" className="btn btn-primary" onClick={onClick}>{label}</button></div>
  );
  switch (state.kind) {
    case "starting":
      return (<><Title>Starting your Fiber node</Title><p className="body status"><Spinner />This takes a few seconds.</p></>);
    case "needs_funds": {
      const p = state.problem;
      return (
        <>
          <Title>Add test CKB to your wallet</Title>
          <p className="body">
            A channel with {name} locks 200 CKB, and about 70 CKB must stay on-chain beside it. You have {formatCkb(state.balance)} on-chain.
          </p>
          {p?.kind === "limit" && <p className="body warn">This wallet or network has already had its free top-up. Use the faucet instead, then check again.</p>}
          {p?.kind === "unavailable" && <p className="body warn">The top-up service isn't available right now. You can use the faucet instead.</p>}
          {p?.kind === "slow" && (
            <p className="body warn">The top-up hasn't arrived after 5 minutes. {p.txHash && <TxLink hash={p.txHash} />}</p>
          )}
          {p && (
            <div className="stack">
              <FaucetLink url={p.faucetUrl} />
              <AddressRow address={state.address} />
            </div>
          )}
          {p === null || p.kind === "unavailable"
            ? primary(p === null ? "Top me up" : "Try the top-up again", onTopUp)
            : primary("Check my balance", () => onEvent({ type: "retry" }))}
          {p === null && <p className="help">Sends {TOPUP_CKB.toLocaleString("en-US")} testnet CKB to this browser's node.</p>}
        </>
      );
    }
    case "topping_up":
      return (<><Title>Sending test CKB</Title><p className="body status"><Spinner />Asking the faucet for {TOPUP_CKB.toLocaleString("en-US")} CKB…</p></>);
    case "waiting_for_funds":
      return (
        <>
          <Title>Waiting for your top-up</Title>
          <p className="body status">
            <Spinner />
            {state.uncertain ? "The top-up may still arrive — checking your balance" : "Checking your balance every 5 seconds"}
          </p>
          {state.txHash && <TxLink hash={state.txHash} />}
          <p className="help">On-chain now: {formatCkb(state.balance)}. The channel opens by itself once it lands.</p>
        </>
      );
    case "ready_to_open":
      return (
        <>
          <Title>{`Open a channel with ${name}`}</Title>
          <p className="body">This locks 200 CKB in a payment channel so you can pay per song. You have {formatCkb(state.balance)} on-chain.</p>
          {primary("Open channel", () => onEvent({ type: "open", now: Date.now() }))}
        </>
      );
    case "channel_low":
      return (
        <>
          <Title>Your channel is running low</Title>
          <p className="body">
            Your channel with {name} has {formatCkb(state.channelBalance)}; a song costs {formatCkb(price)}. Adding funds opens a new 200 CKB channel.
          </p>
          {primary("Add funds to channel", () => onEvent({ type: "open", now: Date.now() }))}
        </>
      );
    case "opening_channel":
      return (
        <>
          <Title>{`Opening your channel with ${name}`}</Title>
          <RecordLoader />
          <p className="body status loader-caption"><span className="elapsed">{`${Math.max(0, Math.floor((now - state.since) / 1000))} s`}</span></p>
          <p className="help">Usually a minute or two while the funding transaction confirms. Keep this page open.</p>
        </>
      );
    case "ready":
      return (<><Title>Channel ready</Title><p className="body success">{`You can pay ${name} for your song.`}</p></>);
    case "error":
      return (
        <>
          <Title>Something got stuck</Title>
          <p className="body error-text" role="alert">{state.message}</p>
          {primary("Try again", () => onEvent({ type: "retry" }))}
        </>
      );
  }
}
