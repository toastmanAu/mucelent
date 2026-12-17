import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderInfo } from "../api/provider";
import { FakeFiberStore, FakeNode } from "../fiber/FakeNode";
import type { ListenerNode } from "../fiber/ListenerNode";
import { RpcNode } from "../fiber/RpcNode";
import { BYO_STORAGE_KEY, KEY_NOTICE_STORAGE_KEY, Wallet } from "./Wallet";

const CKB = 100_000_000n;
const PEER = "0266c510efde4a6aff3dc2a018b995ee501584b924caa519ef9a867f796fb879f2";
const WS = "/dns4/a-ws.example.org/tcp/443/wss/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw";
const FAKE_ADDR = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqgqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq6f4m0q";
const TESTNET = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const TX = "0x" + "ab".repeat(32);

const PROVIDER: ProviderInfo = {
  id: "a", name: "Night Owl Studio", priceShannons: 20 * 1e8, allowance: 10, costs: {}, kinds: ["song"],
  fnnPubkey: PEER, fnnWsAddr: WS, queueEtaS: 0, coverPriceShannons: 0n, songEngine: "yue2",
};

function storeWith(balance: bigint, opts: { openBehaviour?: "ready" | "stall" | "close" } = {}): FakeFiberStore {
  const s = new FakeFiberStore({ balanceShannons: balance, ...opts });
  s.reachable.set(WS, PEER);
  return s;
}

function topupFetch(status: number, body: unknown) {
  return vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response(JSON.stringify(body), { status }));
}

/** Let promises and due timers run (fake timers). */
async function flush(ms = 0): Promise<void> {
  for (let i = 0; i < 20; i++) await act(async () => { await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0); });
}

interface Setup { node?: ListenerNode; provider?: ProviderInfo; fetch?: typeof fetch; createRpcNode?: (url: string, token?: string) => ListenerNode }
function setup(o: Setup = {}) {
  const onReady = vi.fn();
  const node = o.node ?? new FakeNode(storeWith(0n));
  const utils = render(
    <Wallet provider={o.provider ?? PROVIDER} node={node} onReady={onReady} topupFetch={o.fetch} createRpcNode={o.createRpcNode} />,
  );
  return { onReady, node, ...utils };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  localStorage.setItem(KEY_NOTICE_STORAGE_KEY, "1"); // most tests are not the first visit
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wallet (brief)", () => {
  it("an empty node shows a 'Top me up' button", async () => {
    setup();
    await flush();
    expect(screen.getByRole("button", { name: "Top me up" })).toBeTruthy();
    expect(screen.getAllByRole("button").filter((b) => b.classList.contains("btn-primary"))).toHaveLength(1);
  });

  it("a 429 from top-up shows the faucet link and the node's address", async () => {
    const f = topupFetch(429, { reason: "node_limit", faucetUrl: "https://faucet.nervos.org" });
    setup({ fetch: f as unknown as typeof fetch });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Top me up" }));
    await flush();
    expect(JSON.parse(String(f.mock.calls[0]![1]?.body))).toEqual({ address: FAKE_ADDR, nodePubkey: "02" + "aa".repeat(32) });
    const link = screen.getByRole("link", { name: /faucet/i });
    expect(link.getAttribute("href")).toBe("https://faucet.nervos.org/");
    expect(screen.getByText(FAKE_ADDR)).toBeTruthy();
    expect(screen.getByRole("button", { name: /copy address/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Top me up" })).toBeNull();
  });

  it("the opening step shows 'Opening your channel with {provider.name}' and the elapsed seconds", async () => {
    setup({ node: new FakeNode(storeWith(600n * CKB, { openBehaviour: "stall" })) });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /open channel/i }));
    await flush();
    expect(screen.getByRole("heading", { name: "Opening your channel with Night Owl Studio" })).toBeTruthy();
    expect(screen.getByText("0 s")).toBeTruthy();
    expect(document.querySelector(".record-loader")).not.toBeNull();
    await flush(3_000);
    expect(screen.getByText("3 s")).toBeTruthy();
  });

  it("an existing ready channel skips straight to onReady", async () => {
    const store = storeWith(0n);
    store.addChannel(PEER, "ChannelReady", 300n * CKB);
    const { onReady, node } = setup({ node: new FakeNode(store) });
    await flush();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(node);
    expect(store.calls.some((c) => c.method === "open_channel")).toBe(false);
    expect(screen.queryByRole("button", { name: "Top me up" })).toBeNull();
  });

  it("a channel balance below the price shows 'Add funds to channel', which opens a new channel", async () => {
    const store = storeWith(700n * CKB);
    store.addChannel(PEER, "ChannelReady", 5n * CKB);
    const { onReady } = setup({ node: new FakeNode(store, { pollMs: 10 }) });
    await flush();
    expect(onReady).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add funds to channel" }));
    await flush(1_000);
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(1);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("a listener's own (native) fnn opens the channel over the provider's plain TCP address, not wss", async () => {
    // Live finding (Task 18): fnn cannot dial /wss; its connect_peer "succeeds" and never connects.
    class NativeFakeNode extends FakeNode {
      protected override get nativeTransport(): boolean { return true; }
    }
    const TCP = "/ip4/127.0.0.1/tcp/8240/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw";
    const store = new FakeFiberStore({ balanceShannons: 600n * CKB });
    store.reachable.set(TCP, PEER);
    const { onReady } = setup({ node: new NativeFakeNode(store, { pollMs: 10 }), provider: { ...PROVIDER, fnnP2pAddr: TCP } });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /open channel/i }));
    await flush(1_000);
    expect(store.calls.find((c) => c.method === "connect_peer")?.params).toEqual({ address: TCP });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("a native fnn with only a wss address gets a plain message, and nothing is dialled", async () => {
    class NativeFakeNode extends FakeNode {
      protected override get nativeTransport(): boolean { return true; }
    }
    const store = storeWith(600n * CKB);
    setup({ node: new NativeFakeNode(store, { pollMs: 10 }) });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /open channel/i }));
    await flush(1_000);
    expect(screen.getByRole("alert").textContent).toMatch(/your own node can't dial Night Owl Studio/i);
    expect(store.calls.some((c) => c.method === "connect_peer")).toBe(false);
  });

  it("the bring-your-own switch validates the URL and swaps the node", async () => {
    const rpc = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      const result = body.method === "node_info"
        ? { pubkey: "03" + "cc".repeat(32), chain_hash: TESTNET, default_funding_lock_script: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args: "0x453389e7ddca0f8b3dde92a6e6734893ef90a998" } }
        : { channels: [] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
    const ckb = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { capacity: "0x" + (2000n * CKB).toString(16), block_number: "0x1" } }));
    });
    const created: { url: string; token: string | undefined }[] = [];
    const createRpcNode = (url: string, token?: string) => {
      created.push({ url, token });
      return new RpcNode(url, { token, fetch: rpc as unknown as typeof fetch, ckbFetch: ckb as unknown as typeof fetch });
    };
    const browser = new FakeNode(storeWith(0n));
    setup({ node: browser, createRpcNode });
    await flush();
    fireEvent.click(screen.getByRole("switch", { name: /use my own node/i }));
    fireEvent.change(screen.getByLabelText(/rpc url/i), { target: { value: "ftp://127.0.0.1:8227" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toMatch(/http/);
    expect(screen.getByText(/in-browser node/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Top me up" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/rpc url/i), { target: { value: "http://127.0.0.1:8227" } });
    fireEvent.change(screen.getByLabelText(/token/i), { target: { value: "secret-biscuit-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await flush();
    expect(created.at(-1)).toEqual({ url: "http://127.0.0.1:8227", token: "secret-biscuit-token" });
    expect(screen.getByText(/your node at http:\/\/127\.0\.0\.1:8227/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /open channel/i })).toBeTruthy(); // 2,000 CKB on the new node
    expect(rpc.mock.calls.some(([, i]) => new Headers(i?.headers).get("authorization") === "Bearer secret-biscuit-token")).toBe(true);
  });

  it("the first visit shows a one-time key warning with 'Export key'", async () => {
    localStorage.clear();
    const store = storeWith(0n);
    const blobs: Blob[] = [];
    const createObjectURL = vi.fn((b: Blob) => { blobs.push(b); return "blob:mucelent/1"; });
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const clicks: { download: string; href: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ download: this.download, href: this.href });
    });
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    setup({ node: new FakeNode(store) });
    await flush();
    expect(screen.getByText("Your wallet key lives only in this browser. Clearing site data deletes it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Export key" }));
    await flush();
    expect(clicks).toEqual([{ download: "mucelent-key.txt", href: "blob:mucelent/1" }]);
    expect((await blobs[0]!.text()).trim()).toBe(store.key);
    expect(document.body.innerHTML).not.toContain(store.key.slice(2));
    expect(spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n")).not.toContain(store.key.slice(2));
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByText(/lives only in this browser/)).toBeNull();
    expect(localStorage.getItem(KEY_NOTICE_STORAGE_KEY)).toBe("1");
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain(store.key.slice(2));
    }
    cleanup();
    setup({ node: new FakeNode(store) });
    await flush();
    expect(screen.queryByText(/lives only in this browser/)).toBeNull();
  });
});

describe("Wallet (rulings)", () => {
  it("a sent top-up links the tx on the explorer, polls every 5 s, then opens the channel", async () => {
    const store = storeWith(0n, { openBehaviour: "stall" });
    setup({ node: new FakeNode(store), fetch: topupFetch(200, { txHash: TX }) as unknown as typeof fetch });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Top me up" }));
    await flush();
    const link = screen.getByRole("link", { name: /view transaction/i });
    expect(link.getAttribute("href")).toBe(`https://testnet.explorer.nervos.org/transaction/${TX}`);
    store.balance = 1000n * CKB;
    await flush(4_999);
    expect(screen.queryByRole("heading", { name: /opening your channel/i })).toBeNull();
    await flush(1);
    expect(screen.getByRole("heading", { name: "Opening your channel with Night Owl Studio" })).toBeTruthy();
  });

  it("502 topup_uncertain keeps checking the balance and offers no instant retry", async () => {
    const store = storeWith(0n, { openBehaviour: "stall" });
    setup({ node: new FakeNode(store), fetch: topupFetch(502, { reason: "topup_uncertain", faucetUrl: "https://faucet.nervos.org" }) as unknown as typeof fetch });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Top me up" }));
    await flush();
    expect(screen.getByText(/the top-up may still arrive — checking your balance/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /top me up|try/i })).toBeNull();
    store.balance = 1000n * CKB;
    await flush(5_000);
    expect(screen.getByRole("heading", { name: /opening your channel/i })).toBeTruthy();
  });

  it("other top-up failures show the faucet fallback", async () => {
    setup({ fetch: topupFetch(503, { reason: "faucet_unavailable" }) as unknown as typeof fetch });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Top me up" }));
    await flush();
    expect(screen.getByRole("link", { name: /faucet/i }).getAttribute("href")).toBe("https://faucet.nervos.org/");
    expect(screen.getByText(FAKE_ADDR)).toBeTruthy();
  });

  it("BYO: the URL is persisted, the token never is; a saved URL is tried again without a token", async () => {
    const created: { url: string; token: string | undefined }[] = [];
    const swapIn = new FakeNode(storeWith(2000n * CKB));
    setup({ createRpcNode: (url, token) => { created.push({ url, token }); return swapIn; } });
    await flush();
    fireEvent.click(screen.getByRole("switch", { name: /use my own node/i }));
    expect(screen.getByText(/token is kept in memory only/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/rpc url/i), { target: { value: "https://fnn.example.org/rpc" } });
    fireEvent.change(screen.getByLabelText(/token/i), { target: { value: "secret-biscuit-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await flush();
    expect(JSON.parse(localStorage.getItem(BYO_STORAGE_KEY)!)).toEqual({ url: "https://fnn.example.org/rpc" });
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain("secret-biscuit-token");
    }
    expect(sessionStorage.length === 0 || !JSON.stringify({ ...sessionStorage }).includes("secret-biscuit-token")).toBe(true);
    cleanup();
    setup({ createRpcNode: (url, token) => { created.push({ url, token }); return swapIn; } });
    await flush();
    expect(created.at(-1)).toEqual({ url: "https://fnn.example.org/rpc", token: undefined });
  });

  it("BYO: a node that fails start() is not swapped in", async () => {
    const bad = new FakeNode(storeWith(0n));
    vi.spyOn(bad, "start").mockRejectedValue(new Error("this Fiber node is not on CKB testnet"));
    setup({ createRpcNode: () => bad });
    await flush();
    fireEvent.click(screen.getByRole("switch", { name: /use my own node/i }));
    fireEvent.change(screen.getByLabelText(/rpc url/i), { target: { value: "http://127.0.0.1:8227" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toMatch(/testnet/);
    expect(screen.getByText(/in-browser node/i)).toBeTruthy();
    expect(localStorage.getItem(BYO_STORAGE_KEY)).toBeNull();
  });

  it("a provider without a Fiber key or address is plainly unpayable", async () => {
    const store = storeWith(0n);
    setup({ node: new FakeNode(store), provider: { ...PROVIDER, fnnWsAddr: null } });
    await flush();
    expect(screen.getByText(/can't take Fiber payments/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Top me up" })).toBeNull();
    expect(store.calls).toHaveLength(0);
  });

  it("renders the untrusted provider name only as text", async () => {
    const name = '<img src=x onerror="alert(1)">';
    const { container } = setup({ node: new FakeNode(storeWith(600n * CKB, { openBehaviour: "stall" })), provider: { ...PROVIDER, name } });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /open channel/i }));
    await flush();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("heading", { name: `Opening your channel with ${name}` })).toBeTruthy();
  });

  it("a low ready channel plus a pending one waits on the pending one: no channel_low, no top-up", async () => {
    const store = storeWith(100n * CKB); // 500 already locked in the pending channel
    store.addChannel(PEER, "ChannelReady", 5n * CKB);
    store.addChannel(PEER, "AwaitingChannelReady", 500n * CKB, "stall");
    const f = topupFetch(200, { txHash: TX });
    setup({ node: new FakeNode(store), fetch: f as unknown as typeof fetch });
    await flush();
    expect(screen.getByRole("heading", { name: "Opening your channel with Night Owl Studio" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /add funds|top me up/i })).toBeNull();
    store.channels[1]!.state = "ChannelReady"; // the pending channel lands
    await flush(5_000);
    expect(screen.getByRole("heading", { name: "Channel ready" })).toBeTruthy();
    expect(store.calls.filter((c) => c.method === "open_channel")).toHaveLength(0);
    expect(f).not.toHaveBeenCalled();
  });

  it("'Add funds' with too little on-chain still waits on a channel that went pending since start", async () => {
    const store = storeWith(100n * CKB);
    store.addChannel(PEER, "ChannelReady", 5n * CKB);
    const f = topupFetch(200, { txHash: TX });
    setup({ node: new FakeNode(store), fetch: f as unknown as typeof fetch });
    await flush();
    store.addChannel(PEER, "AwaitingChannelReady", 500n * CKB, "stall"); // e.g. opened from another tab
    fireEvent.click(screen.getByRole("button", { name: "Add funds to channel" }));
    await flush();
    expect(screen.getByRole("heading", { name: /opening your channel/i })).toBeTruthy();
    expect(f).not.toHaveBeenCalled();
  });

  it("'Add funds' with too little on-chain and nothing pending goes to needs_funds", async () => {
    const store = storeWith(100n * CKB);
    store.addChannel(PEER, "ChannelReady", 5n * CKB);
    setup({ node: new FakeNode(store) });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Add funds to channel" }));
    await flush();
    expect(screen.getByRole("button", { name: "Top me up" })).toBeTruthy();
  });

  it("locks the own-node switch while a channel opens or a top-up is in flight", async () => {
    setup({ node: new FakeNode(storeWith(600n * CKB, { openBehaviour: "stall" })) });
    await flush();
    fireEvent.click(screen.getByRole("switch", { name: /use my own node/i }));
    fireEvent.change(screen.getByLabelText(/rpc url/i), { target: { value: "http://127.0.0.1:8227" } });
    expect((screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /open channel/i }));
    await flush();
    expect((screen.getByRole("switch", { name: /use my own node/i }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/wait for the current step/i)).toBeTruthy();
  });

  it("locks the switch during topping_up too", async () => {
    let release: (r: Response) => void = () => {};
    const f = vi.fn(() => new Promise<Response>((res) => { release = res; }));
    setup({ fetch: f as unknown as typeof fetch });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Top me up" }));
    await flush();
    expect((screen.getByRole("switch", { name: /use my own node/i }) as HTMLInputElement).disabled).toBe(true);
    release(new Response(JSON.stringify({ reason: "node_limit" }), { status: 429 }));
    await flush();
    expect((screen.getByRole("switch", { name: /use my own node/i }) as HTMLInputElement).disabled).toBe(false);
  });

  it("clears its timers on unmount", async () => {
    const { unmount } = setup({ node: new FakeNode(storeWith(600n * CKB, { openBehaviour: "stall" })) });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /open channel/i }));
    await flush(2_500);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
  });
});
