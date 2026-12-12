// The listener's own Fiber node. It pays the provider's hold invoice, and once the provider
// settles, its own get_payment reveals the preimage K, which is the song's decryption key.
//
// Every Fiber RPC response is untrusted (a BYO node, or a fiber-js build we do not control):
// the fields we read are validated, and a preimage is believed only after sha256(K) == hash.

import { lockToAddress, type Script } from "./ckb";

// ---- constants -------------------------------------------------------------------------

export const SHANNONS_PER_CKB = 100_000_000n;
/**
 * Default channel funding: 200 CKB. fnn requires funding >= its reserve (the commitment cell's
 * occupied capacity + 1 CKB shutdown fee, ~100 CKB; fiber-lib get_funding_and_reserved_amount)
 * and our providers auto-accept from 100 CKB (open_channel_auto_accept_min_ckb_funding_amount).
 * About 100 CKB of it is spendable: 5+ songs. One 1,000 CKB top-up then opens channels to two or
 * more providers.
 */
export const DEFAULT_FUNDING_SHANNONS = 200n * SHANNONS_PER_CKB;
/**
 * On-chain headroom above the funding. An open costs the funding plus a fee of a few thousand
 * shannons (measured live), but what is left must be a valid change cell (61 CKB for a secp256k1
 * lock) or nothing: 70 CKB keeps it valid with margin.
 */
export const OPEN_HEADROOM_SHANNONS = 70n * SHANNONS_PER_CKB;
export const POLL_MS = 2_000;
export const MAX_BACKOFF_MS = 10_000;
export const CHANNEL_READY_TIMEOUT_MS = 5 * 60_000;
export const PEER_CONNECT_TIMEOUT_MS = 30_000;
export const KEEP_CONNECTED_MS = 10_000;
export const CKB_TESTNET_CHAIN_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";

export interface NodeTiming {
  pollMs: number;
  maxBackoffMs: number;
  channelReadyTimeoutMs: number;
  peerConnectTimeoutMs: number;
}
export const DEFAULT_TIMING: NodeTiming = {
  pollMs: POLL_MS,
  maxBackoffMs: MAX_BACKOFF_MS,
  channelReadyTimeoutMs: CHANNEL_READY_TIMEOUT_MS,
  peerConnectTimeoutMs: PEER_CONNECT_TIMEOUT_MS,
};

// ---- public types ------------------------------------------------------------------------

export interface ChannelInfo { state: string; localBalance: bigint }
/** What an invoice asks for, as decoded by the listener's own node. */
export interface InvoiceInfo { paymentHash: string; amountShannons: bigint; currency: string }
/** The only invoice currency Mucelent pays: Fiber on CKB testnet. */
export const INVOICE_CURRENCY = "Fibt";
export type PreimageResult =
  | { status: "Success"; preimage: Uint8Array }
  | { status: "Failed"; error: string; /** The node claimed Success but its preimage is missing or wrong: no refund happened. */ badPreimage?: true };

/** Where a provider's fnn can be dialled: its ws/wss address, and optionally a plain TCP one. */
export interface PeerAddresses { wsAddr: string; p2pAddr: string | null }

export interface ListenerNode {
  start(): Promise<void>;
  /**
   * The address this node dials for that peer (pass it to `openChannel`). The in-browser node can
   * only speak ws/wss; a listener's own fnn prefers plain TCP (it has no wss transport).
   */
  peerAddress(peer: PeerAddresses): string;
  ckbAddress(): Promise<string>;
  /** This node's compressed secp256k1 public key: 66 lowercase hex characters, no 0x (fnn style). */
  nodePubkey(): Promise<string>;
  onchainBalance(): Promise<bigint>;
  /** The best channel to that peer (ready first, then pending, then closing); null if none or only closed. */
  channelTo(peerPubkey: string): Promise<ChannelInfo | null>;
  /** Every non-closed channel to that peer: ready first, then pending, then closing; richest first within each. */
  channelsTo(peerPubkey: string): Promise<ChannelInfo[]>;
  /**
   * Resolves once a channel to the peer is ChannelReady (reusing or waiting for an existing one).
   * `wsAddr` (from `peerAddress`) must end in `/p2p/<peer id>`: `/ws`, `/wss` or `/tls/ws` for the
   * in-browser node; plain TCP or `/ws` for a native fnn, which cannot dial TLS
   * (UnsupportedTransportError).
   * Concurrent calls for one peer share a single open (a call that joins an open already in
   * flight does not change its address or amount); across tabs, Web Locks serialise them.
   * A ready channel counts only if its local balance is at least `minLocalShannons` (default 0);
   * otherwise a new channel is opened next to it (Fiber v0.11 has no splicing). A caller that
   * joined an open made for a lower minimum re-checks once it resolves and, if no channel
   * covers its own minimum, runs its own open pass (under the same lock).
   */
  openChannel(
    peerPubkey: string, wsAddr: string, fundingShannons?: bigint, signal?: AbortSignal, minLocalShannons?: bigint,
  ): Promise<void>;
  /**
   * Holds the link to a peer open until `signal` aborts: checks every `everyMs` and dials again
   * if it dropped (an idle websocket through a proxy is closed after a minute or two). Resolves
   * on abort; a failed check or dial is tried again next round. Rejects only for a bad address.
   */
  keepConnected(peerPubkey: string, wsAddr: string, signal: AbortSignal, everyMs?: number): Promise<void>;
  /** Decodes an invoice through this node (for showing "you are about to pay X CKB"). */
  inspectInvoice(invoice: string): Promise<InvoiceInfo>;
  /**
   * Decodes the invoice first and refuses, before anything is sent, unless its payment hash is
   * `expectedPaymentHash` (the hash the provider returned with it; PaymentHashMismatchError)
   * and its currency is Fibt with a positive amount (InvoiceRejectedError). Then sends the
   * payment and returns at once; the node's echoed hash is checked again as a second layer.
   * Callers must waitPreimage on the provider's hash, never on one the node echoes.
   */
  pay(invoice: string, expectedPaymentHash: string): Promise<{ paymentHash: string }>;
  /**
   * Polls until the payment is definitively Success (with a verified preimage) or Failed.
   * Rejects when `signal` aborts, or with WaitPreimageError on an unexpected local failure
   * (the payment may still be live then, so that is never reported as Failed).
   */
  waitPreimage(paymentHash: string, signal?: AbortSignal): Promise<PreimageResult>;
  /**
   * The node's secret key, for the listener's own backup: `0x` + hex of
   * fiberKey(32 bytes) ‖ ckbKey(32 bytes), i.e. 128 hex characters.
   */
  exportKey(): Promise<string>;
  /**
   * Optional: whether this node already holds its key, checked WITHOUT starting the node or
   * creating a key (the in-browser node). Nodes without it (a BYO fnn) always have one.
   */
  hasKey?(): Promise<boolean>;
}

// ---- errors ------------------------------------------------------------------------------

export class FiberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
/** The node answered with an error (JSON-RPC error object, or a fiber-js command error). */
export class FiberRpcError extends FiberError {
  constructor(readonly method: string, message: string, readonly code: number | null = null) {
    super(`${method}: ${message}`);
  }
}
/** The node could not be reached (network failure, timeout, HTTP error). */
export class FiberUnavailableError extends FiberError {}
/** The node answered something we cannot trust or parse. */
export class FiberProtocolError extends FiberError {}
export class WrongNetworkError extends FiberError {
  constructor(readonly chainHash: string) { super("this Fiber node is not on CKB testnet"); }
}
export class InsufficientFundsError extends FiberError {
  constructor(readonly have: bigint, readonly need: bigint) {
    super(`not enough CKB to open the channel: have ${have} shannons, need ${need}`);
  }
}
export class PeerConnectError extends FiberError {}
/**
 * A native fnn (bring-your-own node) was asked to dial `/wss` or `/tls/ws`. fnn is built without a
 * TLS transport: its connect_peer returns success and then never connects, so refuse up front.
 */
export class UnsupportedTransportError extends FiberError {
  constructor(readonly address: string) {
    super("your own fnn node can't dial a wss address (fnn has no TLS transport), and the provider publishes no plain TCP address");
  }
}

/**
 * The provider's peer address is not one this node can dial: a multiaddr ending in
 * /p2p/<peer id>, over ws/wss for the in-browser node, or plain TCP or /ws for a native fnn.
 * Nothing was dialled.
 */
export class InvalidPeerAddressError extends FiberError {
  constructor(readonly address: string) {
    super("the provider's peer address must be a multiaddr ending in /p2p/<peer id> (ws/wss for the in-browser node, plain TCP or /ws for your own fnn)");
  }
}
export class PaymentHashMismatchError extends FiberProtocolError {
  constructor(readonly expected: string, readonly reported: string, readonly sent = false) {
    super(sent
      ? "the node reported a payment hash that differs from the provider's after sending"
      : "the invoice's payment hash differs from the one the provider returned; not paying");
  }
}
/** The invoice is valid but not one we will pay (wrong currency, no amount); nothing was sent. */
export class InvoiceRejectedError extends FiberError {}
/** waitPreimage stopped on an unexpected local error; the payment's fate is unknown. */
export class WaitPreimageError extends FiberError {
  constructor(cause: unknown) {
    super(`waiting for the preimage failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.cause = cause;
  }
}
export class ChannelOpenTimeoutError extends FiberError {}
export class ChannelClosedError extends FiberError {
  constructor(readonly state: string | null) {
    super(`the channel closed before it became ready${state ? ` (state ${state})` : ""}`);
  }
}

// ---- validation helpers ----------------------------------------------------------------

type Obj = Record<string, unknown>;
const HASH_RE = /^0x[0-9a-f]{64}$/;
const HEX_U_RE = /^0x[0-9a-f]+$/;

export function obj(v: unknown, what: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new FiberProtocolError(`${what}: expected an object`);
  return v as Obj;
}
export function str(o: Obj, k: string, what: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new FiberProtocolError(`${what}.${k}: expected a string`);
  return v;
}
function hexU(o: Obj, k: string, what: string): bigint {
  const v = str(o, k, what).toLowerCase();
  if (!HEX_U_RE.test(v) || v.length > 2 + 32) throw new FiberProtocolError(`${what}.${k}: expected a hex number`);
  return BigInt(v);
}
export function hash32(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const h = v.toLowerCase();
  return HASH_RE.test(h) ? h : null;
}

export function parseScript(v: unknown, what: string): Script {
  const o = obj(v, what);
  const code_hash = str(o, "code_hash", what).toLowerCase();
  const hash_type = str(o, "hash_type", what);
  const args = str(o, "args", what).toLowerCase();
  if (!HASH_RE.test(code_hash)) throw new FiberProtocolError(`${what}.code_hash: expected 32-byte hex`);
  if (hash_type !== "data" && hash_type !== "type" && hash_type !== "data1" && hash_type !== "data2") {
    throw new FiberProtocolError(`${what}.hash_type: unknown value`);
  }
  if (!/^0x([0-9a-f]{2})*$/.test(args)) throw new FiberProtocolError(`${what}.args: expected hex bytes`);
  return { code_hash, hash_type, args };
}

/** A compressed secp256k1 pubkey as fnn prints it: 66 lowercase hex chars, no 0x. */
export function normalizePubkey(pubkey: string): string {
  const p = pubkey.toLowerCase().replace(/^0x/, "");
  if (!/^0[23][0-9a-f]{64}$/.test(p)) throw new TypeError("peer pubkey must be a 33-byte compressed secp256k1 key in hex");
  return p;
}

// host / tcp port / ws | wss | tls/ws / p2p peer id (base58), and nothing else.
const WS_MULTIADDR_RE =
  /^\/(ip4|ip6|dns|dns4|dns6)\/[^/\s]+\/tcp\/(\d{1,5})\/(ws|wss|tls\/ws)\/p2p\/[1-9A-HJ-NP-Za-km-z]{32,64}$/;

/** The in-browser node dials only ws/wss: a provider must not steer it to raw TCP. */
export function validateWsMultiaddr(addr: unknown): string {
  const a = typeof addr === "string" ? addr.trim() : "";
  const m = WS_MULTIADDR_RE.exec(a);
  const port = m ? Number(m[2]) : 0;
  if (!m || port < 1 || port > 65535) throw new InvalidPeerAddressError(String(addr).slice(0, 200));
  return a;
}

// host / tcp port / optional ws / p2p peer id: what a native fnn can dial.
const NATIVE_MULTIADDR_RE =
  /^\/(ip4|ip6|dns|dns4|dns6)\/[^/\s]+\/tcp\/(\d{1,5})(\/ws)?\/p2p\/[1-9A-HJ-NP-Za-km-z]{32,64}$/;

/**
 * An address a native fnn can dial: plain TCP or `/ws`, with a peer id. A `/wss` or `/tls/ws`
 * address is otherwise well formed but unusable (UnsupportedTransportError); junk is invalid.
 */
export function validateNativeMultiaddr(addr: unknown): string {
  const a = typeof addr === "string" ? addr.trim() : "";
  const m = NATIVE_MULTIADDR_RE.exec(a);
  const port = m ? Number(m[2]) : 0;
  if (m && port >= 1 && port <= 65535) return a;
  validateWsMultiaddr(a); // throws InvalidPeerAddressError for junk
  throw new UnsupportedTransportError(a);
}

function normalizeInvoice(invoice: string): string {
  if (typeof invoice !== "string" || invoice.trim() === "") throw new TypeError("invoice must be a non-empty string");
  return invoice.trim();
}

function normalizePaymentHash(h: string): string {
  const n = hash32(h);
  if (!n) throw new TypeError("payment hash must be 32 bytes of 0x-prefixed hex");
  return n;
}

export function hexToBytes(h: string): Uint8Array {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}
export function bytesToHex(b: Uint8Array): string {
  return "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
export async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
}

// ---- timing helpers ----------------------------------------------------------------------

/** Next retry delay after a transient error: starts at the poll interval, doubles, caps at max. */
export function nextBackoff(prev: number, pollMs = POLL_MS, maxMs = MAX_BACKOFF_MS): number {
  return prev <= 0 ? Math.min(pollMs, maxMs) : Math.min(prev * 2, maxMs);
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("aborted", "AbortError");
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => { clearTimeout(t); reject(abortReason(signal!)); };
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---- channel states --------------------------------------------------------------------

const PENDING_STATES = new Set([
  "NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment", "AwaitingTxSignatures", "AwaitingChannelReady",
]);
const READY = "ChannelReady";

function usable(c: ChannelInfo, minLocal: bigint): boolean {
  return c.state === READY && c.localBalance >= minLocal;
}

function rank(state: string): number {
  if (state === READY) return 0;
  if (PENDING_STATES.has(state)) return 1;
  return 2;
}

interface ParsedChannel { pubkey: string; state: string; localBalance: bigint }

function parseChannels(v: unknown): ParsedChannel[] {
  const o = obj(v, "list_channels");
  const list = o["channels"];
  if (!Array.isArray(list)) throw new FiberProtocolError("list_channels.channels: expected an array");
  return list.map((c, i) => {
    const what = `list_channels.channels[${i}]`;
    const co = obj(c, what);
    const state = str(obj(co["state"], `${what}.state`), "state_name", `${what}.state`);
    return { pubkey: str(co, "pubkey", what).toLowerCase().replace(/^0x/, ""), state, localBalance: hexU(co, "local_balance", what) };
  });
}

// ---- shared implementation ------------------------------------------------------------

/**
 * Everything that is the same for a fiber-js node, a BYO fnn and the fake: the subclass only
 * supplies `call` (one Fiber RPC), the CKB capacity lookup, start-up and the key.
 */
interface OpenFlight { promise: Promise<void>; controller: AbortController; waiters: number; minLocal: bigint }

/** Resolves/rejects with `p`, or rejects early when `signal` aborts (p keeps running). */
function raceSignal<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(abortReason(signal));
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

interface LockManagerLike {
  request(name: string, options: { signal?: AbortSignal }, fn: () => Promise<unknown>): Promise<unknown>;
}
function lockManager(): LockManagerLike | null {
  const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  return nav?.locks && typeof nav.locks.request === "function" ? nav.locks : null;
}

export abstract class FiberNodeBase implements ListenerNode {
  protected readonly timing: NodeTiming;
  private readonly opening = new Map<string, OpenFlight>();
  private fundingLock: Script | null = null;
  private pubkey: string | null = null;

  protected constructor(timing: Partial<NodeTiming> = {}) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
  }

  /** True for a native fnn (no wss transport, can dial plain TCP); false for the in-browser node. */
  protected get nativeTransport(): boolean {
    return false;
  }

  peerAddress(peer: PeerAddresses): string {
    return this.nativeTransport ? (peer.p2pAddr ?? peer.wsAddr) : peer.wsAddr;
  }

  /** One Fiber RPC. `params` undefined means "no parameters". Throws FiberError subclasses. */
  protected abstract call(method: string, params?: Obj): Promise<unknown>;
  /** Live capacity (shannons) of cells under this lock. */
  protected abstract fetchCapacity(lock: Script): Promise<bigint>;
  abstract start(): Promise<void>;
  abstract exportKey(): Promise<string>;

  /** node_info, checked to be CKB testnet; remembers the funding lock. */
  protected async loadNodeInfo(): Promise<Script> {
    const info = obj(await this.call("node_info"), "node_info");
    const chain = str(info, "chain_hash", "node_info").toLowerCase();
    if (chain !== CKB_TESTNET_CHAIN_HASH) throw new WrongNetworkError(chain);
    this.fundingLock = parseScript(info["default_funding_lock_script"], "node_info.default_funding_lock_script");
    const pk = info["pubkey"];
    this.pubkey = typeof pk === "string" && /^(0x)?0[23][0-9a-f]{64}$/i.test(pk) ? pk.toLowerCase().replace(/^0x/, "") : null;
    return this.fundingLock;
  }

  async nodePubkey(): Promise<string> {
    if (this.pubkey === null) await this.loadNodeInfo();
    if (this.pubkey === null) throw new FiberProtocolError("node_info.pubkey: expected a 33-byte compressed secp256k1 key");
    return this.pubkey;
  }

  private async lock(): Promise<Script> {
    return this.fundingLock ?? this.loadNodeInfo();
  }

  async ckbAddress(): Promise<string> {
    return lockToAddress(await this.lock(), "ckt");
  }

  async onchainBalance(): Promise<bigint> {
    return this.fetchCapacity(await this.lock());
  }

  async channelTo(peerPubkey: string): Promise<ChannelInfo | null> {
    return (await this.listChannelsTo(normalizePubkey(peerPubkey)))[0] ?? null;
  }

  async channelsTo(peerPubkey: string): Promise<ChannelInfo[]> {
    return this.listChannelsTo(normalizePubkey(peerPubkey));
  }

  /** Every non-closed channel to `peer` (already normalised): ready first, then pending, richest first. */
  private async listChannelsTo(peer: string): Promise<ChannelInfo[]> {
    const all = parseChannels(await this.call("list_channels", { pubkey: peer }));
    // Filter again ourselves: the node's answer is untrusted, and fiber-js may ignore the filter.
    const mine = all.filter((c) => c.pubkey === peer && c.state !== "Closed");
    mine.sort((a, b) => rank(a.state) - rank(b.state) || (b.localBalance > a.localBalance ? 1 : b.localBalance < a.localBalance ? -1 : 0));
    return mine.map((c) => ({ state: c.state, localBalance: c.localBalance }));
  }

  async openChannel(
    peerPubkey: string, wsAddr: string, fundingShannons: bigint = DEFAULT_FUNDING_SHANNONS, signal?: AbortSignal,
    minLocalShannons = 0n,
  ): Promise<void> {
    const peer = normalizePubkey(peerPubkey);
    const addr = this.nativeTransport ? validateNativeMultiaddr(wsAddr) : validateWsMultiaddr(wsAddr);
    if (fundingShannons <= 0n) throw new TypeError("fundingShannons must be positive");
    if (minLocalShannons < 0n) throw new TypeError("minLocalShannons must not be negative");
    signal?.throwIfAborted();

    for (;;) {
      const joined = await this.joinOrStartOpen(peer, addr, fundingShannons, minLocalShannons, signal);
      // An open made for a lower minimum may have resolved on a channel too small for this caller.
      if (joined === null || joined >= minLocalShannons) return;
      if ((await this.listChannelsTo(peer)).some((c) => usable(c, minLocalShannons))) return;
      signal?.throwIfAborted();
    }
  }

  async keepConnected(peerPubkey: string, wsAddr: string, signal: AbortSignal, everyMs = KEEP_CONNECTED_MS): Promise<void> {
    const peer = normalizePubkey(peerPubkey);
    const addr = this.nativeTransport ? validateNativeMultiaddr(wsAddr) : validateWsMultiaddr(wsAddr);
    while (!signal.aborted) {
      // Any failure here is tried again next round: this loop must outlive one bad answer.
      try { await this.redialIfDropped(peer, addr); } catch { /* next round */ }
      try { await sleep(everyMs, signal); } catch { return; }
    }
  }

  /**
   * Single flight per peer: a double click or a double effect joins the open in progress.
   * Returns null if this call started the open, else the minimum the joined open was made for.
   */
  private async joinOrStartOpen(
    peer: string, addr: string, fundingShannons: bigint, minLocal: bigint, signal?: AbortSignal,
  ): Promise<bigint | null> {
    let flight = this.opening.get(peer);
    const joined = flight !== undefined;
    if (!flight) {
      const controller = new AbortController();
      const promise = this.withOpenLock(peer, controller.signal, () => this.openOnce(peer, addr, fundingShannons, minLocal, controller.signal))
        .finally(() => { if (this.opening.get(peer) === flight) this.opening.delete(peer); });
      promise.catch(() => {});
      flight = { promise, controller, waiters: 0, minLocal };
      this.opening.set(peer, flight);
    }
    const f = flight;
    f.waiters++;
    try {
      await raceSignal(f.promise, signal);
      return joined ? f.minLocal : null;
    } finally {
      f.waiters--;
      // Stop the shared open's waiting only when every caller has given up.
      if (f.waiters === 0 && signal?.aborted) f.controller.abort(abortReason(signal));
    }
  }

  /** Cross-tab exclusion where Web Locks exist; same-instance exclusion is the in-flight map. */
  private async withOpenLock(peer: string, signal: AbortSignal, fn: () => Promise<void>): Promise<void> {
    const locks = lockManager();
    if (!locks) return fn();
    await locks.request(`mucelent-open-${peer}`, { signal }, fn);
  }

  /** Runs inside the lock, so it re-checks the peer's channels before opening. */
  private async openOnce(
    peer: string, wsAddr: string, fundingShannons: bigint, minLocal: bigint, signal: AbortSignal,
  ): Promise<void> {
    // A reused channel still needs a live connection to the peer (after a page reload the
    // browser node has none), or send_payment finds no route.
    const existing = await this.listChannelsTo(peer);
    if (existing.some((c) => usable(c, minLocal))) return this.connect(peer, wsAddr, signal);
    if (existing.some((c) => PENDING_STATES.has(c.state))) {
      await this.connect(peer, wsAddr, signal);
      return this.waitReady(peer, wsAddr, minLocal, true, signal);
    }

    const need = fundingShannons + OPEN_HEADROOM_SHANNONS;
    const have = await this.onchainBalance();
    if (have < need) throw new InsufficientFundsError(have, need);

    await this.connect(peer, wsAddr, signal);
    const opened = obj(await this.call("open_channel", {
      pubkey: peer, funding_amount: "0x" + fundingShannons.toString(16), public: false,
    }), "open_channel");
    str(opened, "temporary_channel_id", "open_channel");
    return this.waitReady(peer, wsAddr, minLocal, false, signal);
  }

  private async connect(peer: string, address: string, signal?: AbortSignal): Promise<void> {
    if (await this.isConnected(peer)) return;
    await this.call("connect_peer", { address });
    const deadline = Date.now() + this.timing.peerConnectTimeoutMs;
    while (!(await this.isConnected(peer))) {
      if (Date.now() >= deadline) throw new PeerConnectError(`could not connect to the provider's node at ${address}`);
      await sleep(Math.min(1_000, this.timing.pollMs), signal);
    }
  }

  /** One dial if the peer is not connected. True if it dialled. A failed check or dial is left
   * for the next poll: the wait itself decides when to give up. */
  private async redialIfDropped(peer: string, address: string): Promise<boolean> {
    try {
      if (await this.isConnected(peer)) return false;
      await this.call("connect_peer", { address });
    } catch (e) {
      if (!(e instanceof FiberError)) throw e;
    }
    return true;
  }

  private async isConnected(peer: string): Promise<boolean> {
    const o = obj(await this.call("list_peers"), "list_peers");
    const peers = o["peers"];
    if (!Array.isArray(peers)) throw new FiberProtocolError("list_peers.peers: expected an array");
    return peers.some((p, i) => str(obj(p, `list_peers.peers[${i}]`), "pubkey", "list_peers.peers").toLowerCase().replace(/^0x/, "") === peer);
  }

  /**
   * Polls until a channel to `peer` is ready with at least `minLocal`. Once a pending channel has
   * been seen, losing it (gone, closing, closed) is a ChannelClosedError; transient RPC errors are
   * retried.
   */
  private async waitReady(peer: string, address: string, minLocal: bigint, seenPending: boolean, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.timing.channelReadyTimeoutMs;
    let seen = seenPending;
    let nextRedial = 0;
    for (;;) {
      signal?.throwIfAborted();
      let list: ChannelInfo[] | undefined;
      try {
        list = await this.listChannelsTo(peer);
      } catch (e) {
        if (!(e instanceof FiberError)) throw e;
        list = undefined; // transient: try again
      }
      if (list?.some((c) => usable(c, minLocal))) return;
      const pending = list?.find((c) => PENDING_STATES.has(c.state));
      // The channel we were waiting on, for the messages: the pending one, else any not-ready one.
      const ch = list === undefined ? undefined : (pending ?? list.find((c) => c.state !== READY) ?? null);
      if (pending) seen = true;
      else if (list !== undefined && seen) throw new ChannelClosedError(ch?.state ?? null);
      // The peer cannot send channel_ready over a dropped link (seen live on a phone: the
      // channel sat in AwaitingChannelReady until the next dial). Keep the link up while waiting.
      if (Date.now() >= deadline) {
        throw new ChannelOpenTimeoutError(
          `the channel was not ready after ${Math.round(this.timing.channelReadyTimeoutMs / 1000)} s${ch ? ` (state ${ch.state})` : ""}`);
      }
      if (Date.now() >= nextRedial && (await this.redialIfDropped(peer, address))) {
        nextRedial = Date.now() + Math.min(5_000, this.timing.pollMs * 3);
      }
      await sleep(this.timing.pollMs, signal);
    }
  }

  async inspectInvoice(invoice: string): Promise<InvoiceInfo> {
    const inv = normalizeInvoice(invoice);
    const parsed = obj(obj(await this.call("parse_invoice", { invoice: inv }), "parse_invoice")["invoice"], "parse_invoice.invoice");
    const currency = str(parsed, "currency", "parse_invoice.invoice");
    const paymentHash = hash32(obj(parsed["data"], "parse_invoice.invoice.data")["payment_hash"]);
    if (!paymentHash) throw new FiberProtocolError("parse_invoice.invoice.data.payment_hash: expected 32-byte hex");
    if (parsed["amount"] === undefined || parsed["amount"] === null) throw new InvoiceRejectedError("the invoice has no amount");
    const amountShannons = hexU(parsed, "amount", "parse_invoice.invoice");
    return { paymentHash, amountShannons, currency };
  }

  async pay(invoice: string, expectedPaymentHash: string): Promise<{ paymentHash: string }> {
    const inv = normalizeInvoice(invoice);
    const expected = normalizePaymentHash(expectedPaymentHash);
    // Decode with our own node and check before sending: a provider could hand over an invoice
    // for a different hash, settle it with its own preimage, and never reveal K.
    const info = await this.inspectInvoice(inv);
    if (info.currency !== INVOICE_CURRENCY) throw new InvoiceRejectedError(`the invoice is for ${info.currency.slice(0, 16) || "an unknown currency"}, not ${INVOICE_CURRENCY}`);
    if (info.amountShannons <= 0n) throw new InvoiceRejectedError("the invoice amount is zero");
    if (info.paymentHash !== expected) throw new PaymentHashMismatchError(expected, info.paymentHash);
    const o = obj(await this.call("send_payment", { invoice: inv }), "send_payment");
    const h = hash32(o["payment_hash"]);
    if (!h) throw new FiberProtocolError("send_payment.payment_hash: expected 32-byte hex");
    if (h !== expected) throw new PaymentHashMismatchError(expected, h, true);
    return { paymentHash: expected };
  }

  async waitPreimage(paymentHash: string, signal?: AbortSignal): Promise<PreimageResult> {
    const want = normalizePaymentHash(paymentHash);
    let backoff = 0;
    for (;;) {
      signal?.throwIfAborted();
      let delay = this.timing.pollMs;
      try {
        const result = await this.checkPayment(want);
        if (result) return result;
        backoff = 0;
      } catch (e) {
        if (signal?.aborted) throw abortReason(signal);
        if (!(e instanceof FiberError)) throw new WaitPreimageError(e);
        // Transient or unparseable: keep the payment alive, back off.
        backoff = nextBackoff(backoff, this.timing.pollMs, this.timing.maxBackoffMs);
        delay = backoff;
      }
      await sleep(delay, signal);
    }
  }

  /** One get_payment. Returns a terminal result, null to keep polling; throws FiberError to back off. */
  private async checkPayment(want: string): Promise<PreimageResult | null> {
    const o = obj(await this.call("get_payment", { payment_hash: want }), "get_payment");
    if (hash32(o["payment_hash"]) !== want) throw new FiberProtocolError("get_payment answered for a different payment hash");
    const status = str(o, "status", "get_payment");
    if (status === "Failed") {
      const err = o["failed_error"];
      return { status: "Failed", error: typeof err === "string" && err !== "" ? err.slice(0, 500) : "Failed" };
    }
    if (status !== "Success") return null; // Created, Inflight, or a status we do not know yet
    const pre = hash32(o["payment_preimage"]);
    if (!pre) return { status: "Failed", error: "the node reported Success without a valid preimage", badPreimage: true };
    const preimage = hexToBytes(pre);
    if (bytesToHex(await sha256(preimage)) !== want) {
      return { status: "Failed", error: "the node reported a preimage that does not match the payment hash", badPreimage: true };
    }
    return { status: "Success", preimage };
  }
}
