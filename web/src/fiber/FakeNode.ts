// An in-memory Fiber node for tests and e2e. Deterministic: no timers, no randomness.
// State lives in a FakeFiberStore that several FakeNode instances can share, which is how a
// "page reload" is simulated (new node object, same storage).

import type { Script } from "./ckb";
import { bytesToHex, CKB_TESTNET_CHAIN_HASH, FiberNodeBase, FiberRpcError, FiberUnavailableError, type NodeTiming } from "./ListenerNode";

export type FakePaymentStatus = "Created" | "Inflight" | "Success" | "Failed";
export type OpenBehaviour = "ready" | "stall" | "close";

interface FakePayment { status: FakePaymentStatus; preimage?: string; error?: string }
interface FakeChannel { id: string; pubkey: string; state: string; localBalance: bigint; fate: OpenBehaviour; polls: number }
interface FakeInvoice { hash: string; amountShannons: bigint; currency: string }
export interface FakeCall { method: string; params: Record<string, unknown> | undefined }

const FAKE_LOCK: Script = {
  code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
  hash_type: "type",
  args: "0x0000000000000000000000000000000000000000",
};
const OPEN_STEPS = ["NegotiatingFunding", "CollaboratingFundingTx", "AwaitingTxSignatures", "AwaitingChannelReady"];

export interface FakeStoreOptions {
  balanceShannons?: bigint;
  /** What a newly opened channel does: become ready after a few polls, stay pending, or close. */
  openBehaviour?: OpenBehaviour;
}

export class FakeFiberStore {
  balance: bigint;
  openBehaviour: OpenBehaviour;
  readonly payments = new Map<string, FakePayment>();
  readonly channels: FakeChannel[] = [];
  readonly peers = new Set<string>();
  /** Multiaddr -> pubkey of nodes that connect_peer can reach. */
  readonly reachable = new Map<string, string>();
  readonly calls: FakeCall[] = [];
  /** What hasKey() reports (an in-browser node that never created its key says false). */
  hasKey = true;
  /** Make the next N calls fail as if the node were unreachable. */
  failNext = 0;
  /** Same format as BrowserNode.exportKey: fiberKey(32) ‖ ckbKey(32), hex. */
  readonly key = "0x" + "11".repeat(32) + "22".repeat(32);
  private readonly invoices = new Map<string, FakeInvoice>();

  constructor(opts: FakeStoreOptions = {}) {
    this.balance = opts.balanceShannons ?? 0n;
    this.openBehaviour = opts.openBehaviour ?? "ready";
  }

  /** A fake invoice string for `paymentHash` that FakeNode decodes and pays (20 CKB, Fibt by default). */
  invoice(paymentHash: string, opts: { amountShannons?: bigint; currency?: string } = {}): string {
    const hash = paymentHash.toLowerCase();
    const amountShannons = opts.amountShannons ?? 20n * 100_000_000n;
    const currency = opts.currency ?? "Fibt";
    const inv = `fakeinvoice:${currency}:${amountShannons}:${hash}`;
    this.invoices.set(inv, { hash, amountShannons, currency });
    return inv;
  }
  invoiceInfo(invoice: string): FakeInvoice | undefined {
    return this.invoices.get(invoice);
  }

  /** The provider settled: the payment succeeds with this preimage (not checked here). */
  settle(paymentHash: string, preimage: Uint8Array): void {
    this.payments.set(paymentHash.toLowerCase(), { status: "Success", preimage: bytesToHex(preimage) });
  }
  /** The provider cancelled, or the route failed. */
  fail(paymentHash: string, error = "InvoiceCancelled"): void {
    this.payments.set(paymentHash.toLowerCase(), { status: "Failed", error });
  }
  setStatus(paymentHash: string, status: "Created" | "Inflight"): void {
    this.payments.set(paymentHash.toLowerCase(), { status });
  }

  /** A channel; a pending one moves one step per list_channels poll towards its fate. */
  addChannel(pubkey: string, state: string, localBalance: bigint, fate: OpenBehaviour = "ready"): void {
    this.channels.push({
      id: "0x" + this.channels.length.toString(16).padStart(64, "0"),
      pubkey: pubkey.toLowerCase().replace(/^0x/, ""), state, localBalance, fate, polls: 0,
    });
  }
}

export class FakeNode extends FiberNodeBase {
  constructor(readonly store: FakeFiberStore = new FakeFiberStore(), timing: Partial<NodeTiming> = {}) {
    super(timing);
  }

  async start(): Promise<void> {
    await this.loadNodeInfo();
  }

  async exportKey(): Promise<string> {
    return this.store.key;
  }

  async hasKey(): Promise<boolean> {
    return this.store.hasKey;
  }

  protected async fetchCapacity(): Promise<bigint> {
    return this.store.balance;
  }

  protected async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const s = this.store;
    s.calls.push({ method, params });
    if (s.failNext > 0) {
      s.failNext--;
      throw new FiberUnavailableError(`${method}: fake node unreachable`);
    }
    switch (method) {
      case "node_info":
        return { pubkey: "02" + "aa".repeat(32), chain_hash: CKB_TESTNET_CHAIN_HASH, default_funding_lock_script: FAKE_LOCK };
      case "list_peers":
        return { peers: [...s.peers].map((pubkey) => ({ pubkey, address: `/fake/p2p/${pubkey}` })) };
      case "connect_peer": {
        const pubkey = s.reachable.get(String(params?.["address"]));
        if (!pubkey) throw new FiberRpcError(method, "peer unreachable");
        s.peers.add(pubkey);
        return null;
      }
      case "open_channel": {
        const pubkey = String(params?.["pubkey"]);
        const amount = BigInt(String(params?.["funding_amount"]));
        s.balance -= amount;
        s.addChannel(pubkey, OPEN_STEPS[0]!, amount, s.openBehaviour);
        return { temporary_channel_id: "0x" + "ee".repeat(32) };
      }
      case "list_channels":
        return { channels: this.advanceChannels().map((c) => ({
          channel_id: c.id, pubkey: c.pubkey, state: { state_name: c.state }, local_balance: "0x" + c.localBalance.toString(16),
        })) };
      case "parse_invoice": {
        const inv = s.invoiceInfo(String(params?.["invoice"]));
        if (!inv) throw new FiberRpcError(method, "invalid invoice");
        // Same shape as fnn's real answer (see __fixtures__/parse_invoice.json).
        return { invoice: { currency: inv.currency, amount: "0x" + inv.amountShannons.toString(16), data: { timestamp: "0x0", payment_hash: inv.hash, attrs: [] } } };
      }
      case "send_payment": {
        const hash = s.invoiceInfo(String(params?.["invoice"]))?.hash;
        if (!hash) throw new FiberRpcError(method, "invalid invoice");
        if (!s.payments.has(hash)) s.payments.set(hash, { status: "Inflight" });
        return { payment_hash: hash, status: "Created" };
      }
      case "get_payment": {
        const hash = String(params?.["payment_hash"]);
        const p = s.payments.get(hash);
        if (!p) throw new FiberRpcError(method, "Payment session not found");
        return {
          payment_hash: hash, status: p.status,
          ...(p.preimage ? { payment_preimage: p.preimage } : {}),
          ...(p.error ? { failed_error: p.error } : {}),
        };
      }
      default:
        throw new FiberRpcError(method, "method not supported by FakeNode");
    }
  }

  /** Each list_channels poll moves pending channels one step along: ready, stuck, or closed. */
  private advanceChannels(): FakeChannel[] {
    for (const c of this.store.channels) {
      const step = OPEN_STEPS.indexOf(c.state);
      if (step < 0 || c.fate === "stall") continue;
      c.polls++;
      if (c.fate === "close" && c.polls >= 2) c.state = "Closed";
      else if (c.fate === "ready") c.state = OPEN_STEPS[step + 1] ?? "ChannelReady";
    }
    return this.store.channels;
  }
}
