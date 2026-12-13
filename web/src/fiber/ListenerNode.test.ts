import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import failedFixture from "./__fixtures__/get_payment-failed.json";
import parseFixture from "./__fixtures__/parse_invoice.json";
import successFixture from "./__fixtures__/get_payment-success.json";
import { BrowserNode, type FiberLike } from "./BrowserNode";
import { lockToAddress } from "./ckb";
import { FakeFiberStore, FakeNode } from "./FakeNode";
import {
  ChannelClosedError,
  ChannelOpenTimeoutError,
  DEFAULT_FUNDING_SHANNONS,
  FiberProtocolError,
  InsufficientFundsError,
  InvalidPeerAddressError,
  InvoiceRejectedError,
  UnsupportedTransportError,
  PaymentHashMismatchError,
  WaitPreimageError,
  POLL_MS,
  nextBackoff,
  type NodeTiming,
} from "./ListenerNode";
import { InvalidNodeUrlError, RpcNode, WrongNetworkError } from "./RpcNode";

const FAST: NodeTiming = { pollMs: 2, maxBackoffMs: 10, channelReadyTimeoutMs: 400, peerConnectTimeoutMs: 100 };
const TESTNET_CHAIN_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const PROVIDER_A = "0266c510efde4a6aff3dc2a018b995ee501584b924caa519ef9a867f796fb879f2";
const WS_A = "/ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw";
/** A fake store where provider-a is reachable at WS_A. */
function storeWith(opts: ConstructorParameters<typeof FakeFiberStore>[0]): FakeFiberStore {
  const s = new FakeFiberStore(opts);
  s.reachable.set(WS_A, PROVIDER_A);
  return s;
}
const CKB = 100_000_000n;
const fromHex = (h: string) => Uint8Array.from(h.slice(2).match(/../g)!.map((x) => parseInt(x, 16)));
const toHex = (b: Uint8Array) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
async function sha256Hex(b: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)));
}
const SECP_LOCK = {
  code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
  hash_type: "type" as const,
  args: "0x453389e7ddca0f8b3dde92a6e6734893ef90a998",
};

// ---- mocked JSON-RPC fetch ------------------------------------------------------------

type Handler = (method: string, params: unknown) => unknown;
interface Call { method: string; params: unknown; body: Record<string, unknown>; headers: Headers }

function rpcFetch(handler: Handler) {
  const calls: Call[] = [];
  const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const params = body["params"] as unknown[];
    calls.push({ method: String(body["method"]), params: params[0], body, headers: new Headers(init?.headers) });
    const out = handler(String(body["method"]), params[0]);
    if (out instanceof Response) return out;
    if (out instanceof Error) throw out;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body["id"], result: out }), { status: 200 });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}
const nodeInfo = (chain = TESTNET_CHAIN_HASH) => ({
  pubkey: "035b7e57ad978570307fd05433064a7ec6fe2df3c5d6ceedf484d9a9bf3342ebd0",
  chain_hash: chain,
  default_funding_lock_script: SECP_LOCK,
});

// ---- brief's tests ------------------------------------------------------------------

describe("waitPreimage", () => {
  it("waitPreimage returns preimage from getPayment payment_preimage", async () => {
    const { fn, calls } = rpcFetch((m) => (m === "get_payment" ? successFixture : nodeInfo()));
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
    const r = await node.waitPreimage(successFixture.payment_hash);
    expect(r.status).toBe("Success");
    if (r.status !== "Success") throw new Error("unreachable");
    expect(toHex(r.preimage)).toBe(successFixture.payment_preimage);
    expect(await sha256Hex(r.preimage)).toBe(successFixture.payment_hash);
    expect(calls[0]?.params).toEqual({ payment_hash: successFixture.payment_hash });
  });

  it("waitPreimage reports Failed after cancel", async () => {
    const { fn } = rpcFetch(() => failedFixture);
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
    const r = await node.waitPreimage(failedFixture.payment_hash);
    expect(r).toEqual({ status: "Failed", error: "InvoiceCancelled" });
  });

  it("waitPreimage reports Failed after cancel (FakeNode)", async () => {
    const store = new FakeFiberStore();
    const node = new FakeNode(store, FAST);
    const preimage = new Uint8Array(32).fill(7);
    const hash = await sha256Hex(preimage);
    const { paymentHash } = await node.pay(store.invoice(hash), hash);
    const p = node.waitPreimage(paymentHash);
    setTimeout(() => store.fail(hash, "InvoiceCancelled"), 10);
    expect(await p).toEqual({ status: "Failed", error: "InvoiceCancelled" });
  });

  it("waitPreimage flags a Success whose preimage does not hash to the payment hash", async () => {
    const store = new FakeFiberStore();
    const node = new FakeNode(store, FAST);
    const hash = await sha256Hex(new Uint8Array(32).fill(7));
    await node.pay(store.invoice(hash), hash);
    store.settle(hash, new Uint8Array(32).fill(8)); // wrong K
    expect(await node.waitPreimage(hash)).toEqual({
      status: "Failed", error: "the node reported a preimage that does not match the payment hash", badPreimage: true,
    });
  });

  it("resumes request after reload", async () => {
    const store = new FakeFiberStore();
    const preimage = crypto.getRandomValues(new Uint8Array(32));
    const hash = await sha256Hex(preimage);
    const before = new FakeNode(store, FAST);
    await before.start();
    expect((await before.pay(store.invoice(hash), hash)).paymentHash).toBe(hash);
    // "Reload": a brand-new instance on the same storage still sees the payment.
    const after = new FakeNode(store, FAST);
    await after.start();
    const p = after.waitPreimage(hash);
    setTimeout(() => store.settle(hash, preimage), 10);
    const r = await p;
    expect(r.status).toBe("Success");
    if (r.status === "Success") expect(toHex(r.preimage)).toBe(toHex(preimage));
  });
});

describe("openChannel", () => {
  it("openChannel reuses existing ready channel", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB });
    store.addChannel(PROVIDER_A, "ChannelReady", 380n * CKB);
    store.peers.add(PROVIDER_A);
    const node = new FakeNode(store, FAST);
    await node.start();
    await node.openChannel(PROVIDER_A, WS_A);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
    expect(store.calls.filter((c) => c.method === "connect_peer")).toHaveLength(0);
    expect(await node.channelTo(PROVIDER_A)).toEqual({ state: "ChannelReady", localBalance: 380n * CKB });
  });
});

describe("openChannel reconnect", () => {
  it("reuses a ready channel after a reload but reconnects the peer, so payments can route", async () => {
    const store = storeWith({ balanceShannons: 0n });
    store.addChannel(PROVIDER_A, "ChannelReady", 380n * CKB);
    const node = new FakeNode(store, FAST);
    await node.openChannel(PROVIDER_A, WS_A);
    expect(store.calls.filter((c) => c.method === "connect_peer").map((c) => c.params)).toEqual([{ address: WS_A }]);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
    expect(store.peers.has(PROVIDER_A)).toBe(true);
  });
});

describe("openChannel single flight", () => {
  it("two concurrent calls for the same peer open exactly one channel and both resolve", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB });
    const node = new FakeNode(store, FAST);
    await Promise.all([node.openChannel(PROVIDER_A, WS_A), node.openChannel("0x" + PROVIDER_A, WS_A)]);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
    expect((await node.channelTo(PROVIDER_A))?.state).toBe("ChannelReady");
    // settled: a later call starts fresh and reuses the ready channel
    await node.openChannel(PROVIDER_A, WS_A);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
  });

  it("two node instances (tabs) on shared storage open once when navigator.locks serialises them", async () => {
    const held = new Map<string, Promise<unknown>>();
    const names: string[] = [];
    const locks = {
      request: (name: string, _opts: unknown, fn: () => Promise<unknown>) => {
        names.push(name);
        const prev = held.get(name) ?? Promise.resolve();
        const run = prev.then(fn, fn);
        held.set(name, run.catch(() => {}));
        return run;
      },
    };
    vi.stubGlobal("navigator", { ...navigator, locks });
    try {
      const store = storeWith({ balanceShannons: 10_000n * CKB });
      await Promise.all([new FakeNode(store, FAST).openChannel(PROVIDER_A, WS_A), new FakeNode(store, FAST).openChannel(PROVIDER_A, WS_A)]);
      expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
      expect(names).toEqual([`mucelent-open-${PROVIDER_A}`, `mucelent-open-${PROVIDER_A}`]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("one caller aborting does not abort the other's open", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB });
    const node = new FakeNode(store, FAST);
    const ac = new AbortController();
    const first = node.openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, ac.signal);
    const second = node.openChannel(PROVIDER_A, WS_A);
    ac.abort(new DOMException("stop", "AbortError"));
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).resolves.toBeUndefined();
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
  });
});

describe("openChannel peer address", () => {
  it("accepts ws and wss multiaddrs with a peer id", async () => {
    for (const addr of [
      "/dns4/mucelent-a-ws.wyltekindustries.com/tcp/443/wss/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw",
      "/ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw",
      "/dns4/x.example/tcp/443/tls/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw",
    ]) {
      const store = new FakeFiberStore({ balanceShannons: 10_000n * CKB });
      store.reachable.set(addr, PROVIDER_A);
      await new FakeNode(store, FAST).openChannel(PROVIDER_A, addr);
      expect(store.calls.find((c) => c.method === "connect_peer")?.params, addr).toEqual({ address: addr });
    }
  });

  it("rejects plain tcp, missing peer ids and junk before dialling", async () => {
    for (const addr of [
      "/ip4/10.0.0.1/tcp/22/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw",
      "/ip4/127.0.0.1/tcp/8240/ws",
      "/ip4/127.0.0.1/tcp/99999/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw",
      "/ip4/127.0.0.1/tcp/8240/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw/p2p-circuit",
      "/unix/tmp/sock/ws/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw",
      "ws://127.0.0.1:8240",
    ]) {
      const store = new FakeFiberStore({ balanceShannons: 10_000n * CKB });
      store.addChannel(PROVIDER_A, "ChannelReady", 1n);
      const err = await new FakeNode(store, FAST).openChannel(PROVIDER_A, addr).catch((e: unknown) => e);
      expect(err, addr).toBeInstanceOf(InvalidPeerAddressError);
      expect(store.calls, addr).toHaveLength(0);
    }
  });
});

// ---- Task 18 live finding: a native fnn (BYO) cannot dial /wss ---------------------------
describe("peer address for a native fnn (bring your own node)", () => {
  const PEER_ID = "Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw";
  const WSS = `/dns4/mucelent-a-ws.wyltekindustries.com/tcp/443/wss/p2p/${PEER_ID}`;
  const TCP = `/ip4/127.0.0.1/tcp/8240/p2p/${PEER_ID}`;
  const rpc = () => {
    const r = rpcFetch((m) => {
      if (m === "list_peers") return { peers: r.calls.some((c) => c.method === "connect_peer") ? [{ pubkey: PROVIDER_A }] : [] };
      if (m === "list_channels") return { channels: [] };
      return nodeInfo();
    });
    return r;
  };

  it("the browser node always dials the ws address", () => {
    const node = new FakeNode(new FakeFiberStore(), FAST);
    expect(node.peerAddress({ wsAddr: WSS, p2pAddr: TCP })).toBe(WSS);
    expect(node.peerAddress({ wsAddr: WSS, p2pAddr: null })).toBe(WSS);
  });

  it("an RpcNode prefers the plain TCP address, else the ws address", () => {
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: rpc().fn, timing: FAST });
    expect(node.peerAddress({ wsAddr: WSS, p2pAddr: TCP })).toBe(TCP);
    expect(node.peerAddress({ wsAddr: WS_A, p2pAddr: null })).toBe(WS_A);
  });

  it("an RpcNode dials a TCP multiaddr", async () => {
    const r = rpc();
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: FAST });
    await node.openChannel(PROVIDER_A, TCP).catch(() => {}); // only the dial matters here
    expect(r.calls.find((c) => c.method === "connect_peer")?.params).toEqual({ address: TCP });
  });

  it("an RpcNode refuses /wss and /tls/ws before dialling: fnn has no TLS transport and would fail silently", async () => {
    for (const addr of [WSS, `/dns4/x.example/tcp/443/tls/ws/p2p/${PEER_ID}`]) {
      const r = rpc();
      const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: FAST });
      const err = await node.openChannel(PROVIDER_A, addr).catch((e: unknown) => e);
      expect(err, addr).toBeInstanceOf(UnsupportedTransportError);
      expect(r.calls.filter((c) => c.method === "connect_peer"), addr).toHaveLength(0);
    }
  });

  it("an RpcNode still refuses junk and addresses without a peer id", async () => {
    for (const addr of ["/ip4/127.0.0.1/tcp/8240", "/ip4/127.0.0.1/tcp/0/p2p/" + PEER_ID, "/unix/x/p2p/" + PEER_ID, "tcp://127.0.0.1:8240"]) {
      const r = rpc();
      const err = await new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: FAST }).openChannel(PROVIDER_A, addr).catch((e: unknown) => e);
      expect(err, addr).toBeInstanceOf(InvalidPeerAddressError);
      expect(r.calls, addr).toHaveLength(0);
    }
  });
});

describe("RpcNode URL", () => {
  it("RpcNode refuses non-http(s) URLs", () => {
    for (const u of ["ws://127.0.0.1:8227", "file:///etc/passwd", "javascript:alert(1)", "127.0.0.1:8227", "", "ftp://x"]) {
      expect(() => new RpcNode(u), u).toThrow(InvalidNodeUrlError);
    }
    expect(() => new RpcNode("http://127.0.0.1:8227")).not.toThrow();
    expect(() => new RpcNode("https://fnn.example.com/rpc")).not.toThrow();
  });
});

// ---- ruling 2: trust the preimage only after verifying it ----------------------------

describe("preimage verification", () => {
  it("a doctored preimage (sha256 mismatch) is Failed, never Success", async () => {
    const doctored = { ...successFixture, payment_preimage: successFixture.payment_preimage.replace(/c8$/, "c9") };
    const { fn } = rpcFetch(() => doctored);
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
    const r = await node.waitPreimage(successFixture.payment_hash);
    expect(r.status).toBe("Failed");
  });

  it("Success with a missing or malformed preimage is Failed", async () => {
    for (const bad of [undefined, "0x1234", "nothex", 42]) {
      const { fn } = rpcFetch(() => ({ ...successFixture, payment_preimage: bad }));
      const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
      expect((await node.waitPreimage(successFixture.payment_hash)).status, String(bad)).toBe("Failed");
    }
  });

  it("FakeNode settled with the wrong preimage is Failed", async () => {
    const store = new FakeFiberStore();
    const hash = await sha256Hex(new Uint8Array(32).fill(1));
    const node = new FakeNode(store, FAST);
    await node.pay(store.invoice(hash), hash);
    store.settle(hash, new Uint8Array(32).fill(2));
    expect((await node.waitPreimage(hash)).status).toBe("Failed");
  });

  it("a response for a different payment hash is not trusted", async () => {
    let n = 0;
    const { fn } = rpcFetch(() => (++n < 3 ? successFixture : failedFixture));
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
    // The mismatched answers are ignored (retried); only the matching Failed counts.
    const r = await node.waitPreimage(failedFixture.payment_hash);
    expect(r.status).toBe("Failed");
    expect(n).toBe(3);
  });
});

// ---- ruling 3: polling -------------------------------------------------------------

describe("waitPreimage polling", () => {
  afterEach(() => vi.useRealTimers());

  it("polls every 2 s by default and keeps going through Created and Inflight", async () => {
    expect(POLL_MS).toBe(2000);
    vi.useFakeTimers();
    const store = new FakeFiberStore();
    const node = new FakeNode(store);
    const hash = "0x" + "ab".repeat(32);
    await node.pay(store.invoice(hash), hash);
    store.setStatus(hash, "Created");
    const ac = new AbortController();
    const p = node.waitPreimage(hash, ac.signal);
    p.catch(() => {});
    const polls = () => store.calls.filter((c) => c.method === "get_payment").length;
    await vi.advanceTimersByTimeAsync(0);
    expect(polls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(polls()).toBe(1);
    store.setStatus(hash, "Inflight");
    await vi.advanceTimersByTimeAsync(1);
    expect(polls()).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(polls()).toBe(3);
    ac.abort();
    await expect(p).rejects.toThrow();
  });

  it("transient RPC errors are retried and do not fail the payment", async () => {
    let n = 0;
    const { fn } = rpcFetch(() => {
      n++;
      if (n === 1) return new TypeError("fetch failed");
      if (n === 2) return new Response("bad gateway", { status: 502 });
      if (n === 3) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "busy" } }));
      if (n === 4) return new Response("not json{", { status: 200 });
      if (n === 5) return { status: "SomethingNew" };
      if (n === 6) return { ...successFixture, status: "Inflight", payment_preimage: undefined };
      return successFixture;
    });
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
    const r = await node.waitPreimage(successFixture.payment_hash);
    expect(r.status).toBe("Success");
    expect(n).toBe(7);
  });

  it("backoff doubles from the poll interval and caps at 10 s", () => {
    const seq: number[] = [];
    let b = 0;
    for (let i = 0; i < 5; i++) seq.push((b = nextBackoff(b)));
    expect(seq).toEqual([2000, 4000, 8000, 10000, 10000]);
  });

  it("honours the abort signal", async () => {
    const store = new FakeFiberStore();
    const node = new FakeNode(store, FAST);
    const hash = "0x" + "cd".repeat(32);
    await node.pay(store.invoice(hash), hash);
    const ac = new AbortController();
    const p = node.waitPreimage(hash, ac.signal);
    setTimeout(() => ac.abort(new DOMException("stop", "AbortError")), 10);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("an unexpected local failure rejects with a typed error, never Failed", async () => {
    const store = new FakeFiberStore();
    const preimage = new Uint8Array(32).fill(9);
    const hash = await sha256Hex(preimage);
    const node = new FakeNode(store, FAST);
    await node.pay(store.invoice(hash), hash);
    store.settle(hash, preimage);
    const spy = vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new Error("subtle broke"));
    try {
      const err = await node.waitPreimage(hash).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WaitPreimageError);
      expect((err as Error).cause).toMatchObject({ message: "subtle broke" });
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects a malformed payment hash argument", async () => {
    const node = new FakeNode(new FakeFiberStore(), FAST);
    await expect(node.waitPreimage("0x1234")).rejects.toThrow(TypeError);
  });
});

// ---- ruling 6: openChannel -------------------------------------------------------------

describe("openChannel paths", () => {
  it("waits for a pending channel instead of opening a second one", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB });
    store.addChannel(PROVIDER_A, "AwaitingTxSignatures", 500n * CKB);
    const node = new FakeNode(store, FAST);
    await node.openChannel(PROVIDER_A, WS_A);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
    expect((await node.channelTo(PROVIDER_A))?.state).toBe("ChannelReady");
  });

  it("connects over ws and opens with 200 CKB by default, then waits for ChannelReady", async () => {
    // fnn needs funding >= its reserve (~100 CKB: commitment cell + 1 CKB shutdown fee) and the
    // providers auto-accept from 100 CKB; 200 leaves ~100 CKB spendable (5+ songs).
    expect(DEFAULT_FUNDING_SHANNONS).toBe(200n * CKB);
    const store = storeWith({ balanceShannons: 270n * CKB });
    const node = new FakeNode(store, FAST);
    await node.openChannel("0x" + PROVIDER_A.toUpperCase().replace(/^0/, "0"), WS_A);
    const connect = store.calls.find((c) => c.method === "connect_peer");
    expect(connect?.params).toEqual({ address: WS_A });
    const open = store.calls.find((c) => c.method === "open_channel");
    expect(open?.params).toEqual({ pubkey: PROVIDER_A, funding_amount: "0x4a817c800", public: false });
    expect((await node.channelTo(PROVIDER_A))?.state).toBe("ChannelReady");
  });

  it("refuses to open when the balance is below funding + 70 CKB (the change must be a valid cell)", async () => {
    const store = storeWith({ balanceShannons: 269n * CKB });
    const node = new FakeNode(store, FAST);
    const err = await node.openChannel(PROVIDER_A, WS_A).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InsufficientFundsError);
    expect(err).toMatchObject({ have: 269n * CKB, need: 270n * CKB });
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
  });

  it("fails clearly when the channel never becomes ready", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB, openBehaviour: "stall" });
    const node = new FakeNode(store, FAST);
    await expect(node.openChannel(PROVIDER_A, WS_A)).rejects.toBeInstanceOf(ChannelOpenTimeoutError);
  });

  it("fails clearly when the channel closes during negotiation", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB, openBehaviour: "close" });
    const node = new FakeNode(store, FAST);
    await expect(node.openChannel(PROVIDER_A, WS_A)).rejects.toBeInstanceOf(ChannelClosedError);
  });

  it("honours an abort signal while waiting", async () => {
    const store = storeWith({ balanceShannons: 10_000n * CKB, openBehaviour: "stall" });
    const node = new FakeNode(store, { ...FAST, channelReadyTimeoutMs: 60_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new DOMException("stop", "AbortError")), 20);
    await expect(node.openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("channelTo ignores closed channels and other peers", async () => {
    const store = new FakeFiberStore();
    store.addChannel(PROVIDER_A, "Closed", 1n);
    store.addChannel("03d49ff2f3e8162aa69cf53ea00042db8dd680b330a8cf02f389e00b95c990be53", "ChannelReady", 5n);
    expect(await new FakeNode(store, FAST).channelTo(PROVIDER_A)).toBeNull();
  });

  it("a malformed list_channels response is a protocol error", async () => {
    const { fn } = rpcFetch((m) => (m === "list_channels" ? { channels: [{ pubkey: PROVIDER_A, state: "ChannelReady" }] } : nodeInfo()));
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn, timing: FAST });
    await expect(node.channelTo(PROVIDER_A)).rejects.toBeInstanceOf(FiberProtocolError);
  });
});

// ---- ruling 7: pay ---------------------------------------------------------------------

describe("pay", () => {
  const H = parseFixture.invoice.data.payment_hash;
  /** parse_invoice answers `parsed`; send_payment echoes `echo` (default: the parsed hash). */
  const payNode = (parsed: unknown = parseFixture, echo: string = H) => {
    const r = rpcFetch((m) => (m === "parse_invoice" ? parsed : { payment_hash: echo, status: "Created" }));
    return { node: new RpcNode("http://127.0.0.1:8227", { fetch: r.fn, timing: FAST }), calls: r.calls };
  };
  const sends = (calls: { method: string }[]) => calls.filter((c) => c.method === "send_payment").length;

  it("inspectInvoice reads the real parse_invoice fixture", async () => {
    const { node, calls } = payNode();
    expect(await node.inspectInvoice(" fibt1invoice ")).toEqual({ paymentHash: H, amountShannons: 20n * CKB, currency: "Fibt" });
    expect(calls.map((c) => [c.method, c.params])).toEqual([["parse_invoice", { invoice: "fibt1invoice" }]]);
  });

  it("parses first, then sends, and returns the provider's hash without polling", async () => {
    const { node, calls } = payNode();
    expect(await node.pay("fibt1invoice", H.toUpperCase().replace("0X", "0x"))).toEqual({ paymentHash: H });
    expect(calls.map((c) => c.method)).toEqual(["parse_invoice", "send_payment"]);
    expect(calls[1]?.params).toEqual({ invoice: "fibt1invoice" });
  });

  it("an invoice whose hash is not the provider's hash is refused before any send_payment", async () => {
    const { node, calls } = payNode();
    const err = await node.pay("fibt1invoice", successFixture.payment_hash).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentHashMismatchError);
    expect(sends(calls)).toBe(0);
    await expect(node.pay("fibt1invoice", "0x1234")).rejects.toThrow(TypeError);
    expect(sends(calls)).toBe(0);
  });

  it("a mainnet or other-currency invoice is refused before any send_payment", async () => {
    for (const currency of ["Fibb", "Fibd", "fibt", ""]) {
      const { node, calls } = payNode({ invoice: { ...parseFixture.invoice, currency } });
      const err = await node.pay("fibt1invoice", H).catch((e: unknown) => e);
      expect(err, currency).toBeInstanceOf(InvoiceRejectedError);
      expect(sends(calls), currency).toBe(0);
    }
  });

  it("an invoice without an amount, or a malformed parse, is refused before any send_payment", async () => {
    const { amount: _drop, ...noAmount } = parseFixture.invoice;
    const cases: [unknown, unknown][] = [
      [{ invoice: noAmount }, InvoiceRejectedError],
      [{ invoice: { ...parseFixture.invoice, amount: "0x0" } }, InvoiceRejectedError],
      [{ invoice: { ...parseFixture.invoice, amount: "lots" } }, FiberProtocolError],
      [{ invoice: { ...parseFixture.invoice, data: { payment_hash: "0x12" } } }, FiberProtocolError],
      [{}, FiberProtocolError],
    ];
    for (const [parsed, cls] of cases) {
      const { node, calls } = payNode(parsed);
      const err = await node.pay("fibt1invoice", H).catch((e: unknown) => e);
      expect(err, JSON.stringify(parsed)).toBeInstanceOf(cls as new () => Error);
      expect(sends(calls)).toBe(0);
    }
  });

  it("still refuses when the node's echoed hash differs after sending (second layer)", async () => {
    const { node } = payNode(parseFixture, failedFixture.payment_hash);
    await expect(node.pay("fibt1invoice", H)).rejects.toBeInstanceOf(PaymentHashMismatchError);
  });

  it("a send_payment answer without a valid hash is a protocol error", async () => {
    const r = rpcFetch((m) => (m === "parse_invoice" ? parseFixture : { status: "Created" }));
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: r.fn, timing: FAST });
    await expect(node.pay("fibt1invoice", H)).rejects.toBeInstanceOf(FiberProtocolError);
  });

  it("FakeNode parses its own invoices and enforces the same checks", async () => {
    const store = new FakeFiberStore();
    const node = new FakeNode(store, FAST);
    const h = "0x" + "ab".repeat(32);
    expect(await node.inspectInvoice(store.invoice(h, { amountShannons: 7n * CKB }))).toEqual({ paymentHash: h, amountShannons: 7n * CKB, currency: "Fibt" });
    await expect(node.pay(store.invoice(h), "0x" + "cd".repeat(32))).rejects.toBeInstanceOf(PaymentHashMismatchError);
    await expect(node.pay(store.invoice(h, { currency: "Fibb" }), h)).rejects.toBeInstanceOf(InvoiceRejectedError);
    expect(store.calls.filter((c) => c.method === "send_payment")).toHaveLength(0);
  });
});

// ---- ruling 5: RpcNode transport --------------------------------------------------------

describe("RpcNode transport", () => {
  it("sends JSON-RPC 2.0 with params wrapped in a 1-element list, plus an optional bearer token", async () => {
    const { fn, calls } = rpcFetch(() => nodeInfo());
    await new RpcNode("http://127.0.0.1:8227", { fetch: fn }).start();
    expect(calls[0]?.body).toMatchObject({ jsonrpc: "2.0", method: "node_info", params: [] });
    expect(calls[0]?.headers.get("authorization")).toBeNull();
    const t = rpcFetch(() => parseFixture);
    await new RpcNode("http://127.0.0.1:8227", { fetch: t.fn, token: "biscuit-xyz" }).inspectInvoice("fibt1x");
    expect(t.calls[0]?.body["params"]).toEqual([{ invoice: "fibt1x" }]);
    expect(t.calls[0]?.headers.get("authorization")).toBe("Bearer biscuit-xyz");
  });

  it("start refuses a node that is not on CKB testnet", async () => {
    const { fn } = rpcFetch(() => nodeInfo("0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5"));
    await expect(new RpcNode("http://127.0.0.1:8227", { fetch: fn }).start()).rejects.toBeInstanceOf(WrongNetworkError);
  });

  it("ckbAddress derives the testnet address from the node's funding lock", async () => {
    const { fn } = rpcFetch(() => nodeInfo());
    const node = new RpcNode("http://127.0.0.1:8227", { fetch: fn });
    expect(await node.ckbAddress()).toBe(
      "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq29xwy70hw2p79nmh5j5mn8xjyna7g2nxq0tplw6");
  });

  it("onchainBalance asks the CKB indexer for the funding lock's capacity", async () => {
    const node = rpcFetch(() => nodeInfo());
    const ckb = rpcFetch(() => ({ capacity: "0x2540be400", block_number: "0x1" }));
    const n = new RpcNode("http://127.0.0.1:8227", { fetch: node.fn, ckbFetch: ckb.fn });
    expect(await n.onchainBalance()).toBe(100n * CKB);
    expect(ckb.calls[0]?.body["params"]).toEqual([{ script: SECP_LOCK, script_type: "lock" }]);
  });

  it("exportKey is refused: the key lives in the listener's own fnn", async () => {
    await expect(new RpcNode("http://127.0.0.1:8227").exportKey()).rejects.toThrow(/own fnn/);
  });
});

// ---- ckb address ---------------------------------------------------------------------

describe("lockToAddress", () => {
  it("matches the addresses recorded in the spike", () => {
    expect(lockToAddress(SECP_LOCK)).toBe(
      "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq29xwy70hw2p79nmh5j5mn8xjyna7g2nxq0tplw6");
  });
});

// ---- ruling 4: BrowserNode keys -----------------------------------------------------

function fakeFiber() {
  const starts: { fiberKey: Uint8Array; ckbKey: Uint8Array | undefined; prefix: string | undefined; config: string }[] = [];
  const fiber: FiberLike = {
    getDefaultConfig: () => 'fiber:\n  listening_addr: "/ip4/0.0.0.0/tcp/8228"\n  bootnode_addrs:\n    - "/ip4/1.2.3.4/tcp/8228/p2p/Qm"\n  announce_listening_addr: true\nckb:\n  rpc_url: "x"\n',
    start: async (config, fiberKey, ckbKey, _spec, _lvl, prefix) => { starts.push({ fiberKey, ckbKey, prefix, config }); },
    invokeCommand: async (name) => (name === "node_info" ? nodeInfo() : {}),
    stop: async () => {},
  };
  return { fiber, starts };
}

describe("BrowserNode keys", () => {
  it("generates the key once, stores it in its own IndexedDB store, and reuses it", async () => {
    const keyDbName = `keys-${Math.random()}`;
    const a = fakeFiber();
    const first = new BrowserNode({ keyDbName, createFiber: () => a.fiber });
    await first.start();
    const exported = await first.exportKey();
    expect(exported).toMatch(/^0x[0-9a-f]{128}$/);
    const b = fakeFiber();
    const second = new BrowserNode({ keyDbName, createFiber: () => b.fiber });
    await second.start();
    expect(await second.exportKey()).toBe(exported);
    expect(toHex(b.starts[0]!.fiberKey)).toBe(toHex(a.starts[0]!.fiberKey));
    expect(toHex(b.starts[0]!.ckbKey!)).toBe(toHex(a.starts[0]!.ckbKey!));
    // the backup is exactly the two keys fiber-js was started with, and they differ
    expect(toHex(a.starts[0]!.fiberKey) + toHex(a.starts[0]!.ckbKey!).slice(2)).toBe(exported);
    expect(toHex(a.starts[0]!.fiberKey)).not.toBe(toHex(a.starts[0]!.ckbKey!));
    const dbs = (await indexedDB.databases()).map((d) => d.name);
    expect(dbs).toContain(keyDbName);
    expect(dbs).not.toContain("mucelent-requests");
    const fakeKey = await new FakeNode(new FakeFiberStore()).exportKey();
    expect(fakeKey).toMatch(/^0x[0-9a-f]{128}$/);
  });

  it("hasKey reports the stored key without creating one or starting fiber-js", async () => {
    const keyDbName = `k-${Math.random()}`;
    const f = fakeFiber();
    const node = new BrowserNode({ keyDbName, createFiber: () => f.fiber });
    expect(await node.hasKey()).toBe(false);
    expect(await node.hasKey()).toBe(false); // still none: asking did not create it
    expect(f.starts).toHaveLength(0);
    await node.start();
    expect(await new BrowserNode({ keyDbName, createFiber: () => fakeFiber().fiber }).hasKey()).toBe(true);
  });

  it("importKey restores a backup and refuses to replace a different stored key", async () => {
    const backup = "0x" + "01".repeat(32) + "02".repeat(32);
    const f = fakeFiber();
    const node = new BrowserNode({ keyDbName: `k-${Math.random()}`, createFiber: () => f.fiber });
    await node.importKey(backup);
    await node.importKey(backup.toUpperCase().replace("0X", "0x")); // same key again: fine
    await node.start();
    expect(toHex(f.starts[0]!.fiberKey)).toBe("0x" + "01".repeat(32));
    expect(toHex(f.starts[0]!.ckbKey!)).toBe("0x" + "02".repeat(32));
    await expect(node.importKey("0x" + "03".repeat(32) + "04".repeat(32))).rejects.toThrow(/already stored/);
    expect(await node.exportKey()).toBe(backup);
    await expect(node.importKey("0x1234")).rejects.toThrow(TypeError);
    await expect(node.importKey("0x" + "00".repeat(64))).rejects.toThrow(TypeError);
  });

  it("different browsers (key stores) get different keys", async () => {
    const a = new BrowserNode({ keyDbName: `k-${Math.random()}`, createFiber: () => fakeFiber().fiber });
    const b = new BrowserNode({ keyDbName: `k-${Math.random()}`, createFiber: () => fakeFiber().fiber });
    await a.start(); await b.start();
    expect(await a.exportKey()).not.toBe(await b.exportKey());
  });

  it("never logs the key", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    const f = fakeFiber();
    const node = new BrowserNode({ keyDbName: `k-${Math.random()}`, createFiber: () => f.fiber });
    await node.start();
    const key = (await node.exportKey()).slice(2);
    const logged = spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n");
    for (const k of [key, toHex(f.starts[0]!.fiberKey).slice(2), toHex(f.starts[0]!.ckbKey!).slice(2)]) {
      expect(logged).not.toContain(k);
    }
    expect(f.starts[0]!.config).not.toContain(key);
    spies.forEach((s) => s.mockRestore());
  });

  it("starts fiber-js with a browser config: no tcp listener announced, own IndexedDB prefix", async () => {
    const f = fakeFiber();
    await new BrowserNode({ keyDbName: `k-${Math.random()}`, createFiber: () => f.fiber }).start();
    const { config, prefix } = f.starts[0]!;
    expect(config).toContain("announce_listening_addr: false");
    expect(config).not.toContain("1.2.3.4");
    expect(prefix).toBe("/mucelent-node");
  });
});

// ---- Task 15: nodePubkey and topping up an existing channel ---------------------------

describe("nodePubkey", () => {
  it("FakeNode returns a deterministic compressed key", async () => {
    const a = await new FakeNode(new FakeFiberStore()).nodePubkey();
    expect(a).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(await new FakeNode(new FakeFiberStore()).nodePubkey()).toBe(a);
  });

  it("RpcNode reads it from node_info and normalises 0x / upper case", async () => {
    const { fn } = rpcFetch(() => ({ ...nodeInfo(), pubkey: "0x035B7E57AD978570307FD05433064A7EC6FE2DF3C5D6CEEDF484D9A9BF3342EBD0" }));
    expect(await new RpcNode("http://127.0.0.1:8227", { fetch: fn }).nodePubkey())
      .toBe("035b7e57ad978570307fd05433064a7ec6fe2df3c5d6ceedf484d9a9bf3342ebd0");
  });

  it("BrowserNode reads it from fiber-js node_info", async () => {
    const f = fakeFiber();
    const node = new BrowserNode({ keyDbName: `k-${Math.random()}`, createFiber: () => f.fiber });
    expect(await node.nodePubkey()).toBe(nodeInfo().pubkey);
  });

  it("refuses a node_info pubkey that is not 02/03 + 64 hex", async () => {
    for (const bad of [undefined, 42, "04" + "aa".repeat(32), "02" + "aa".repeat(31), "02" + "zz".repeat(32), "02" + "aa".repeat(33)]) {
      const { fn } = rpcFetch(() => ({ ...nodeInfo(), pubkey: bad }));
      await expect(new RpcNode("http://127.0.0.1:8227", { fetch: fn }).nodePubkey()).rejects.toBeInstanceOf(FiberProtocolError);
    }
  });
});

describe("openChannel with a minimum local balance", () => {
  it("opens a second channel when the ready one cannot carry the payment, and waits for the new one", async () => {
    const store = storeWith({ balanceShannons: 700n * CKB });
    store.addChannel(PROVIDER_A, "ChannelReady", 5n * CKB);
    const node = new FakeNode(store, FAST);
    await node.openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, undefined, 20n * CKB);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
    expect(store.channels.map((c) => c.state)).toEqual(["ChannelReady", "ChannelReady"]);
    expect(await node.channelTo(PROVIDER_A)).toEqual({ state: "ChannelReady", localBalance: DEFAULT_FUNDING_SHANNONS });
  });

  it("reuses a ready channel that already covers the minimum", async () => {
    const store = storeWith({ balanceShannons: 700n * CKB });
    store.addChannel(PROVIDER_A, "ChannelReady", 30n * CKB);
    await new FakeNode(store, FAST).openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, undefined, 20n * CKB);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
  });

  it("waits for a pending channel next to a too-small ready one instead of opening a third", async () => {
    const store = storeWith({ balanceShannons: 700n * CKB });
    store.addChannel(PROVIDER_A, "ChannelReady", 5n * CKB);
    store.addChannel(PROVIDER_A, "AwaitingTxSignatures", 500n * CKB);
    await new FakeNode(store, FAST).openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, undefined, 20n * CKB);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
    expect(store.channels[1]?.state).toBe("ChannelReady");
  });

  it("a new channel that closes is still a ChannelClosedError while a small ready one exists", async () => {
    const store = storeWith({ balanceShannons: 700n * CKB, openBehaviour: "close" });
    store.addChannel(PROVIDER_A, "ChannelReady", 5n * CKB);
    await expect(new FakeNode(store, FAST).openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, undefined, 20n * CKB))
      .rejects.toBeInstanceOf(ChannelClosedError);
  });
});

// ---- Task 15 fix round 1 ----------------------------------------------------------------

describe("channelsTo and per-caller minimums", () => {
  it("channelsTo lists every non-closed channel to the peer, ready first", async () => {
    const store = storeWith({});
    store.addChannel(PROVIDER_A, "ChannelReady", 5n * CKB);
    store.addChannel(PROVIDER_A, "AwaitingTxSignatures", 500n * CKB, "stall");
    store.addChannel(PROVIDER_A, "Closed", 9n * CKB);
    store.addChannel("03" + "dd".repeat(32), "ChannelReady", 1n);
    expect(await new FakeNode(store, FAST).channelsTo("0x" + PROVIDER_A)).toEqual([
      { state: "ChannelReady", localBalance: 5n * CKB },
      { state: "AwaitingTxSignatures", localBalance: 500n * CKB },
    ]);
  });

  it("a joiner with a higher minimum still ends with a usable channel; the first caller opens nothing", async () => {
    const store = storeWith({ balanceShannons: 700n * CKB });
    store.addChannel(PROVIDER_A, "ChannelReady", 5n * CKB);
    const node = new FakeNode(store, FAST);
    const a = node.openChannel(PROVIDER_A, WS_A); // min 0: the small channel is enough
    const b = node.openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, undefined, 20n * CKB);
    await Promise.all([a, b]);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
    expect((await node.channelsTo(PROVIDER_A)).some((c) => c.state === "ChannelReady" && c.localBalance >= 20n * CKB)).toBe(true);
  });

  it("a joiner with a lower minimum rides the stricter open without a second one", async () => {
    const store = storeWith({ balanceShannons: 700n * CKB });
    store.addChannel(PROVIDER_A, "ChannelReady", 5n * CKB);
    const node = new FakeNode(store, FAST);
    await Promise.all([
      node.openChannel(PROVIDER_A, WS_A, DEFAULT_FUNDING_SHANNONS, undefined, 20n * CKB),
      node.openChannel(PROVIDER_A, WS_A),
    ]);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
  });
});

// ---- live finding (phone, 2026-12-11): the peer link dropped while the channel was opening ----
describe("waiting for a channel keeps the peer connected", () => {
  it("dials the peer again if the link drops, so the channel can become ready", async () => {
    // The channel only becomes ready once the peer has been dialled a second time, as on the
    // phone: the provider's node cannot send channel_ready to a peer that is not connected.
    let polls = 0;
    const dials = () => r.calls.filter((c) => c.method === "connect_peer").length;
    const r = rpcFetch((m) => {
      if (m === "list_peers") return { peers: (dials() === 1 && polls < 3) || dials() >= 2 ? [{ pubkey: PROVIDER_A }] : [] };
      if (m === "list_channels") {
        polls++;
        return { channels: [{ channel_id: "0x" + "11".repeat(32), pubkey: PROVIDER_A,
          state: { state_name: dials() >= 2 ? "ChannelReady" : "AwaitingChannelReady" }, local_balance: "0x" + (100n * CKB).toString(16) }] };
      }
      return nodeInfo();
    });
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: { ...FAST, channelReadyTimeoutMs: 2_000 } });
    await node.openChannel(PROVIDER_A, WS_A);
    expect(r.calls.filter((c) => c.method === "connect_peer").map((c) => c.params)).toEqual([{ address: WS_A }, { address: WS_A }]);
  });

  it("a redial that fails does not end the wait: it is tried again", async () => {
    let polls = 0;
    const dials = () => r.calls.filter((c) => c.method === "connect_peer").length;
    const r = rpcFetch((m) => {
      if (m === "connect_peer" && dials() === 2) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "dial failed" } }), { status: 200 });
      if (m === "list_peers") return { peers: (dials() === 1 && polls < 2) || dials() >= 3 ? [{ pubkey: PROVIDER_A }] : [] };
      if (m === "list_channels") {
        polls++;
        return { channels: [{ channel_id: "0x" + "11".repeat(32), pubkey: PROVIDER_A,
          state: { state_name: dials() >= 3 ? "ChannelReady" : "AwaitingChannelReady" }, local_balance: "0x" + (100n * CKB).toString(16) }] };
      }
      return nodeInfo();
    });
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: { ...FAST, channelReadyTimeoutMs: 2_000 } });
    await node.openChannel(PROVIDER_A, WS_A);
    expect(dials()).toBe(3);
  });
});

describe("waiting for a channel does not hammer a peer that will not stay connected", () => {
  it("spaces its dials out while the link stays down", async () => {
    let dialled = 0, heldOnce = false;
    const r = rpcFetch((m) => {
      if (m === "connect_peer") { dialled++; return {}; }
      // The first dial holds just long enough for the open to start; after that every dial
      // "succeeds" and the link never holds.
      if (m === "list_peers") {
        if (dialled === 1 && !heldOnce) { heldOnce = true; return { peers: [{ pubkey: PROVIDER_A }] }; }
        return { peers: [] };
      }
      if (m === "list_channels") return { channels: [{ channel_id: "0x" + "11".repeat(32), pubkey: PROVIDER_A,
        state: { state_name: "AwaitingChannelReady" }, local_balance: "0x" + (100n * CKB).toString(16) }] };
      return nodeInfo();
    });
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: { ...FAST, pollMs: 10, peerConnectTimeoutMs: 20, channelReadyTimeoutMs: 300 } });
    await expect(node.openChannel(PROVIDER_A, WS_A)).rejects.toBeInstanceOf(ChannelOpenTimeoutError);
    const polls = r.calls.filter((c) => c.method === "list_channels").length;
    const dials = r.calls.filter((c) => c.method === "connect_peer").length;
    expect(polls).toBeGreaterThan(8);
    expect(dials).toBeLessThan(polls / 2); // one dial per 3 polls, not one per poll
  });
});

describe("waiting for a channel gives up at its deadline", () => {
  it("does not dial again once the deadline has passed", async () => {
    let dialled = 0;
    const r = rpcFetch((m) => {
      if (m === "connect_peer") { dialled++; return {}; }
      // Up when the open starts (so it does not dial), down ever after.
      if (m === "list_peers") return { peers: r.calls.filter((c) => c.method === "list_peers").length <= 1 ? [{ pubkey: PROVIDER_A }] : [] };
      if (m === "list_channels") return { channels: [{ channel_id: "0x" + "11".repeat(32), pubkey: PROVIDER_A,
        state: { state_name: "AwaitingChannelReady" }, local_balance: "0x" + (100n * CKB).toString(16) }] };
      return nodeInfo();
    });
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: { ...FAST, pollMs: 10, channelReadyTimeoutMs: 0 } });
    await expect(node.openChannel(PROVIDER_A, WS_A)).rejects.toBeInstanceOf(ChannelOpenTimeoutError);
    expect(dialled).toBe(0);
  });
});

describe("keepConnected (the song screen holds the provider link open)", () => {
  it("dials when the link is down, leaves a live link alone, and stops when aborted", async () => {
    let up = false;
    const r = rpcFetch((m) => {
      if (m === "connect_peer") { up = true; return {}; }
      if (m === "list_peers") return { peers: up ? [{ pubkey: PROVIDER_A }] : [] };
      return nodeInfo();
    });
    const dials = () => r.calls.filter((c) => c.method === "connect_peer").length;
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: r.fn, timing: FAST });
    const ac = new AbortController();
    const done = node.keepConnected(PROVIDER_A, WS_A, ac.signal, 5);
    await vi.waitFor(() => expect(dials()).toBe(1));
    await new Promise((res) => setTimeout(res, 40));
    expect(dials()).toBe(1); // connected: no more dials
    up = false; // the link drops
    await vi.waitFor(() => expect(dials()).toBe(2));
    ac.abort();
    await done; // resolves, never rejects
    const after = r.calls.length;
    await new Promise((res) => setTimeout(res, 30));
    expect(r.calls.length).toBe(after);
  });

  it("survives an unexpected error from the node and checks again next round", async () => {
    // Not a FiberError: the transport wraps its own failures, so this stands for a bug or a
    // wasm-side throw below it.
    let checks = 0;
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: rpcFetch(() => nodeInfo()).fn, timing: FAST });
    (node as unknown as { call: () => Promise<unknown> }).call = async () => { checks++; throw new TypeError("boom"); };
    const ac = new AbortController();
    const done = node.keepConnected(PROVIDER_A, WS_A, ac.signal, 5);
    await vi.waitFor(() => expect(checks).toBeGreaterThanOrEqual(3));
    ac.abort();
    await done;
  });

  it("refuses an address the node cannot dial before starting", async () => {
    const node = new RpcNode("http://127.0.0.1:8252", { fetch: rpcFetch(() => nodeInfo()).fn, timing: FAST });
    await expect(node.keepConnected(PROVIDER_A, "/dns4/x.example/tcp/443/wss/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw", new AbortController().signal))
      .rejects.toBeInstanceOf(UnsupportedTransportError);
  });
});
