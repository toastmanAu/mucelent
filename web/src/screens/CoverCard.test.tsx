import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderClient, type CoverItem, type CoverSet } from "../api/provider";
import { FakeFiberStore, FakeNode } from "../fiber/FakeNode";
import { FiberRpcError, type NodeTiming } from "../fiber/ListenerNode";
import { parseDirectory, type ProviderEntry } from "../state/flow";
import { CoverCard } from "./CoverCard";

// Real WebCrypto for K, its hash and the blob; a stubbed fetch plays the provider; FakeNode plays
// the listener's own node. Object URLs are stubbed so every create/revoke can be counted.

const FAST: Partial<NodeTiming> = { pollMs: 2, maxBackoffMs: 10, channelReadyTimeoutMs: 2_000, peerConnectTimeoutMs: 500 };
const PEER = "02" + "11".repeat(32);
const WS = "/ip4/127.0.0.1/tcp/8230/ws/p2p/QmFakePeerAxphaxzzzzzzzzzzzzzzzzzzzzzzzzzz";
const BASE = "https://p.example";
const RID = "a".repeat(32);
const PRICE = 200_000_000n;
const FILES = `${BASE}/files`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const entry: ProviderEntry = parseDirectory([{
  id: "a", name: "Night Owl Studio", price_shannons: 2e9, allowance: 10, costs: { song: 3 }, kinds: ["song"],
  fnn_pubkey: PEER, fnn_ws_addr: WS, queue_eta_s: 60, cover_price_shannons: Number(PRICE), url: BASE, online: true,
}])[0]!;

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (b: Uint8Array) => "0x" + toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)));
async function encrypt(k: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", k as BufferSource, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("mucelent/song/v1") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext as BufferSource));
  return Uint8Array.from([...new TextEncoder().encode("MUC1"), ...nonce, ...ct]);
}
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

const previewUrl = (i: number) => `${FILES}/${RID}-c${i}-preview.jpg`;
const blobUrl = (i: number) => `${FILES}/${RID}-c${i}.muc`;
function item(index: number, state: CoverItem["state"] = "ready", paymentHash: string | null = null): CoverItem {
  return { index, state, previewUrl: previewUrl(index), paymentHash, blobUrl: state === "ready" ? null : blobUrl(index) };
}
const set = (state: CoverSet["state"], items: CoverItem[] = []): CoverSet => ({ state, priceShannons: PRICE, items });
const readySet = (...over: CoverItem[]) => set("ready", [0, 1, 2, 3].map((i) => over.find((o) => o.index === i) ?? item(i)));
const setJson = (s: CoverSet) => ({
  state: s.state, price_shannons: Number(s.priceShannons),
  items: s.items.map((i) => ({ index: i.index, state: i.state, preview_url: i.previewUrl, payment_hash: i.paymentHash, blob_url: i.blobUrl })),
});

interface Key { k: Uint8Array; hash: string; blob: Uint8Array }
async function newKey(): Promise<Key> {
  const k = crypto.getRandomValues(new Uint8Array(32));
  return { k, hash: await sha(k), blob: await encrypt(k, PNG) };
}

/**
 * The provider. `view` is what GET /requests/{rid} reports as covers; `invoice` answers each POST
 * for an invoice in turn (the last one repeats). Files: previews and blobs by URL.
 */
interface World {
  view: CoverSet;
  invoice: (() => Response | Promise<Response>)[];
  startCovers: () => Response;
  files: Map<string, Uint8Array | Promise<Response>>;
  calls: string[];
  signals: Map<string, AbortSignal | undefined>;
}
function stubWorld(w: Partial<World> = {}): World {
  const world: World = {
    view: set("none"), invoice: [], startCovers: () => json(setJson(set("making"))),
    files: new Map(), calls: [], signals: new Map(), ...w,
  };
  for (let i = 0; i < 4; i++) if (!world.files.has(previewUrl(i))) world.files.set(previewUrl(i), new Uint8Array([0xff, 0xd8, i]));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    world.calls.push(`${method} ${url}`);
    world.signals.set(url, init?.signal ?? undefined);
    if (method === "GET" && url === `${BASE}/requests/${RID}`) {
      return json({ state: "settled", credits_left: 1, queue_position: null, eta_s: null, iterations: [], covers: setJson(world.view) });
    }
    if (method === "POST" && url === `${BASE}/requests/${RID}/covers`) return world.startCovers();
    if (method === "POST" && /\/covers\/\d\/invoice$/.test(url)) {
      const next = world.invoice.length > 1 ? world.invoice.shift()! : world.invoice[0];
      return next ? next() : json({ reason: "not_ready" }, 409);
    }
    const f = world.files.get(url);
    if (f instanceof Uint8Array) return new Response(f as BodyInit);
    if (f) return f;
    return json({ reason: "not_found" }, 404);
  }));
  return world;
}

let created: Blob[];
let revoked: string[];
beforeEach(() => {
  created = [];
  revoked = [];
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: vi.fn((b: Blob) => { created.push(b); return `blob:mock/${created.length}`; }),
    revokeObjectURL: vi.fn((u: string) => { revoked.push(u); }),
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });

function fundedStore(): FakeFiberStore {
  const store = new FakeFiberStore({ balanceShannons: 10_000n * 100_000_000n });
  store.reachable.set(WS, PEER);
  return store;
}
function renderCard(covers: CoverSet | null, node: FakeNode, onChanged = vi.fn(), sendDeadlineMs?: number) {
  const props = { provider: new ProviderClient(BASE), node, entry, requestId: RID, onChanged, sendDeadlineMs };
  const r = render(<CoverCard {...props} covers={covers} />);
  return { ...r, onChanged, rerenderWith: (c: CoverSet | null) => r.rerender(<CoverCard {...props} covers={c} />) };
}
/** A provider that answers this cover's invoice POST and reports it invoiced afterwards. */
function invoiceFor(world: World, store: FakeFiberStore, index: number, key: Key, opts: { amount?: bigint; invoiceHash?: string } = {}) {
  const amount = opts.amount ?? PRICE;
  world.invoice.push(() => {
    world.view = readySet(item(index, "invoiced", key.hash));
    const inv = store.invoice(opts.invoiceHash ?? key.hash, { amountShannons: amount });
    return json({ invoice_address: inv, payment_hash: key.hash, amount_shannons: Number(amount) });
  });
  world.files.set(blobUrl(index), key.blob);
}
const unlockButton = () => screen.getByRole("button", { name: "Unlock full size · 2 CKB" });
const sends = (store: FakeFiberStore) => store.calls.filter((c) => c.method === "send_payment").length;

describe("CoverCard", () => {
  it("shows Create cover art when no set exists and starts one", async () => {
    const world = stubWorld();
    const { onChanged, rerenderWith } = renderCard(set("none"), new FakeNode(fundedStore(), FAST));
    expect(screen.getByRole("heading", { name: "Cover art" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create cover art" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(world.calls).toContain(`POST ${BASE}/requests/${RID}/covers`);
    rerenderWith(set("making"));
    expect(screen.getByText("Making four covers…")).toBeTruthy();
    expect(document.querySelector(".record-loader")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Create cover art" })).toBeNull();
  });

  it("shows four previews when the set is ready", async () => {
    stubWorld();
    const { unmount } = renderCard(readySet(), new FakeNode(fundedStore(), FAST));
    expect(screen.getByText("Pick one to unlock at full size")).toBeTruthy();
    for (let i = 1; i <= 4; i++) {
      const img = await screen.findByRole("img", { name: `Cover option ${i}` });
      expect(img.getAttribute("src")).toMatch(/^blob:/);
    }
    expect(created).toHaveLength(4);
    expect(created.every((b) => b.type === "image/jpeg")).toBe(true);
    // Choosing one marks it with more than colour.
    const second = screen.getByRole("button", { name: "Cover option 2" });
    fireEvent.click(second);
    expect(second.getAttribute("aria-pressed")).toBe("true");
    expect(within(second).getByText("Selected")).toBeTruthy();
    unmount();
    expect(revoked.sort()).toEqual(["blob:mock/1", "blob:mock/2", "blob:mock/3", "blob:mock/4"]);
  });

  it("unlock checks the invoice amount and hash before paying", async () => {
    // Each case breaks exactly one agreement: the invoice our node decodes, the provider's quote,
    // the price in the view, the price in /info, and the hash.
    const cases = [
      { what: "invoice amount", invoiceAmount: 3n * PRICE, quoted: PRICE, view: PRICE, advertised: PRICE, hash: false },
      { what: "quoted amount", invoiceAmount: PRICE, quoted: 3n * PRICE, view: PRICE, advertised: PRICE, hash: false },
      { what: "view price", invoiceAmount: PRICE, quoted: PRICE, view: 3n * PRICE, advertised: PRICE, hash: false },
      { what: "advertised price", invoiceAmount: PRICE, quoted: PRICE, view: PRICE, advertised: 3n * PRICE, hash: false },
      { what: "zero everywhere", invoiceAmount: 0n, quoted: 0n, view: 0n, advertised: 0n, hash: false },
      { what: "hash", invoiceAmount: PRICE, quoted: PRICE, view: PRICE, advertised: PRICE, hash: true },
    ];
    for (const c of cases) {
      const store = fundedStore();
      const key = await newKey();
      const other = await newKey();
      const covers = { ...readySet(), priceShannons: c.view };
      const world = stubWorld({ view: covers });
      world.invoice.push(() => {
        world.view = { ...readySet(item(0, "invoiced", key.hash)), priceShannons: c.view };
        const inv = store.invoice(c.hash ? other.hash : key.hash, { amountShannons: c.invoiceAmount });
        return json({ invoice_address: inv, payment_hash: key.hash, amount_shannons: Number(c.quoted) });
      });
      const node = new FakeNode(store, FAST);
      const pay = vi.spyOn(node, "pay");
      const advertisedEntry = { ...entry, info: { ...entry.info, coverPriceShannons: c.advertised } };
      render(<CoverCard provider={new ProviderClient(BASE)} node={node} entry={advertisedEntry} requestId={RID} covers={covers} onChanged={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
      fireEvent.click(screen.getByRole("button", { name: /^Unlock full size · / })); // the label shows the view's price
      const alert = await screen.findByRole("alert");
      expect(alert.textContent, c.what).toMatch(c.hash ? /doesn't match this cover/ : /different amount/);
      expect(pay, c.what).not.toHaveBeenCalled();
      expect(sends(store), c.what).toBe(0);
      cleanup();
    }
  });

  it("unlock refuses when the refreshed view reports a different hash for that cover", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    const other = await newKey();
    invoiceFor(world, store, 0, key);
    const answer = world.invoice[0]!;
    world.invoice[0] = () => { const r = answer(); world.view = readySet(item(0, "invoiced", other.hash)); return r; };
    const node = new FakeNode(store, FAST);
    const pay = vi.spyOn(node, "pay");
    renderCard(readySet(), node);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    expect((await screen.findByRole("alert")).textContent).toMatch(/doesn't match this cover/);
    expect(pay).not.toHaveBeenCalled();
  });

  it("unlock pays, waits for the key, decrypts and shows the full image with Download", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    invoiceFor(world, store, 1, key);
    const node = new FakeNode(store, FAST);
    const open = vi.spyOn(node, "openChannel");
    const realPay = node.pay.bind(node);
    // The provider settles once the payment arrives: our node learns K.
    vi.spyOn(node, "pay").mockImplementation(async (inv, h) => { const r = await realPay(inv, h); store.settle(key.hash, key.k); return r; });
    const { onChanged } = renderCard(readySet(), node);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 2" }));
    fireEvent.click(unlockButton());
    const full = await screen.findByRole("img", { name: "Cover art, full size" });
    expect(full.getAttribute("src")).toMatch(/^blob:/);
    const download = screen.getByRole("link", { name: "Download" });
    expect(download.getAttribute("href")).toBe(full.getAttribute("src"));
    expect(download.getAttribute("download")).toBe("mucelent-cover-2.png");
    expect(screen.getByText("Unlocked", { selector: "p" })).toBeTruthy();
    // The peer is connected with room for the cover price before paying.
    expect(open).toHaveBeenCalledWith(PEER.toLowerCase(), WS, undefined, expect.any(AbortSignal), PRICE);
    expect(sends(store)).toBe(1);
    expect(world.calls.filter((c) => c.endsWith("/covers/1/invoice"))).toHaveLength(1);
    // The decrypted PNG is what the page shows.
    const png = created.find((b) => b.type === "image/png")!;
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(PNG);
    expect(onChanged).toHaveBeenCalled();
    // K is never written to browser storage.
    const kHex = toHex(key.k);
    for (const st of [localStorage, sessionStorage]) {
      for (let i = 0; i < st.length; i++) expect(st.getItem(st.key(i)!) ?? "").not.toContain(kHex);
    }
  });

  it("Unlock is disabled while a payment for that cover is in flight in this tab", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    invoiceFor(world, store, 0, key);
    const node = new FakeNode(store, FAST);
    const gate = deferred<void>();
    const realPay = node.pay.bind(node);
    const pay = vi.spyOn(node, "pay").mockImplementation(async (inv, h) => { await gate.promise; return realPay(inv, h); });
    renderCard(readySet(), node);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    const button = unlockButton();
    // A double click inside one render: the second click still finds the button enabled.
    act(() => { button.click(); button.click(); });
    await waitFor(() => expect(pay).toHaveBeenCalledTimes(1));
    expect((unlockButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(unlockButton());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(world.calls.filter((c) => c.endsWith("/invoice"))).toHaveLength(1);
    expect(pay).toHaveBeenCalledTimes(1);
    // Another cover is not blocked by this one.
    fireEvent.click(screen.getByRole("button", { name: "Cover option 3" }));
    expect((unlockButton() as HTMLButtonElement).disabled).toBe(false);
    gate.resolve();
  });

  it("an invoiced cover resumes via POST, and a payment the node already sent goes straight to the key", async () => {
    const store = fundedStore();
    const key = await newKey();
    const invoiced = readySet(item(2, "invoiced", key.hash));
    const world = stubWorld({ view: invoiced });
    invoiceFor(world, store, 2, key);
    store.settle(key.hash, key.k); // paid earlier (another tab, or before a reload)
    const node = new FakeNode(store, FAST);
    const pay = vi.spyOn(node, "pay").mockRejectedValue(new FiberRpcError("send_payment", "Payment session already exists"));
    renderCard(invoiced, node);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 3" }));
    // The provider reporting "invoiced" does not disable Unlock: there may be no invoice yet.
    expect((unlockButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(unlockButton());
    expect(await screen.findByRole("img", { name: "Cover art, full size" })).toBeTruthy();
    expect(world.calls.filter((c) => c.endsWith("/covers/2/invoice"))).toHaveLength(1);
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it("a 502 fiber_unavailable from the provider shows a retry that works", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    world.invoice.push(() => json({ reason: "fiber_unavailable" }, 502));
    invoiceFor(world, store, 0, key);
    const node = new FakeNode(store, FAST);
    const realPay = node.pay.bind(node);
    vi.spyOn(node, "pay").mockImplementation(async (inv, h) => { const r = await realPay(inv, h); store.settle(key.hash, key.k); return r; });
    renderCard(readySet(), node);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    expect((await screen.findByRole("alert")).textContent).toMatch(/Fiber node isn't answering/);
    expect(sends(store)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("img", { name: "Cover art, full size" })).toBeTruthy();
    expect(sends(store)).toBe(1);
  });

  it("a settled cover unlocks again on mount without paying", async () => {
    const store = fundedStore();
    const key = await newKey();
    const settled = readySet(item(3, "settled", key.hash));
    const world = stubWorld({ view: settled });
    world.files.set(blobUrl(3), key.blob);
    store.settle(key.hash, key.k); // the node keeps the preimage of a past payment
    const node = new FakeNode(store, FAST);
    const wait = vi.spyOn(node, "waitPreimage");
    renderCard(settled, node);
    const full = await screen.findByRole("img", { name: "Cover art, full size" });
    expect(full.getAttribute("src")).toMatch(/^blob:/);
    expect(wait.mock.calls[0]![0]).toBe(key.hash);
    expect(screen.getByRole("button", { name: "Cover option 4" }).getAttribute("aria-pressed")).toBe("true");
    expect(sends(store)).toBe(0);
    expect(world.calls.some((c) => c.endsWith("/invoice"))).toBe(false);
  });

  it("a key that does not hash to the cover's payment hash is never used to decrypt", async () => {
    const store = fundedStore();
    const key = await newKey();
    const wrong = await newKey();
    const settled = readySet(item(0, "settled", key.hash));
    const world = stubWorld({ view: settled });
    // The blob opens with the wrong key: only the hash check can refuse it.
    world.files.set(blobUrl(0), wrong.blob);
    const node = new FakeNode(store, FAST);
    vi.spyOn(node, "waitPreimage").mockResolvedValue({ status: "Success", preimage: wrong.k });
    renderCard(settled, node);
    expect((await screen.findByRole("alert")).textContent).toMatch(/key doesn't match this cover's payment/);
    expect(screen.queryByRole("img", { name: "Cover art, full size" })).toBeNull();
    expect(created.some((b) => b.type === "image/png")).toBe(false);
  });

  it("a failed payment shows the error and leaves the cover locked with a retry", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    invoiceFor(world, store, 0, key);
    const node = new FakeNode(store, FAST);
    const realPay = node.pay.bind(node);
    vi.spyOn(node, "pay").mockImplementation(async (inv, h) => { const r = await realPay(inv, h); store.fail(key.hash); return r; });
    renderCard(readySet(), node);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    expect((await screen.findByRole("alert")).textContent).toMatch(/payment didn't go through/);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: "Cover art, full size" })).toBeNull();
  });

  it("failed set offers one retry; unavailable shows the final message", async () => {
    const world = stubWorld();
    const { onChanged, rerenderWith } = renderCard(set("failed"), new FakeNode(fundedStore(), FAST));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(world.calls).toContain(`POST ${BASE}/requests/${RID}/covers`);
    rerenderWith(set("unavailable"));
    expect(screen.getByText("Cover art isn't available for this song.")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("a send refused before any payment exists stops waiting, shows the error and pays again on retry", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    invoiceFor(world, store, 0, key);
    const node = new FakeNode(store, FAST);
    const realPay = node.pay.bind(node);
    const pay = vi.spyOn(node, "pay").mockRejectedValueOnce(new FiberRpcError("send_payment", "Failed to build route: no path found"));
    renderCard(readySet(), node, vi.fn(), 50);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    // No payment session ever exists for this hash: the wait ends at the deadline.
    expect((await screen.findByRole("alert")).textContent).toMatch(/no path found/);
    const retry = screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(screen.queryByRole("img", { name: "Cover art, full size" })).toBeNull();
    pay.mockImplementation(async (inv, h) => { const r = await realPay(inv, h); store.settle(key.hash, key.k); return r; });
    fireEvent.click(retry);
    expect(await screen.findByRole("img", { name: "Cover art, full size" })).toBeTruthy();
    expect(pay).toHaveBeenCalledTimes(2);
    expect(sends(store)).toBe(1);
  });

  it.each(["channel does not exist", "Payment session does not already exist"])("a send refused with %j is not taken as already sent: it hits the deadline and offers a retry", async (refusal) => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    invoiceFor(world, store, 0, key);
    const node = new FakeNode(store, FAST);
    vi.spyOn(node, "pay").mockRejectedValue(new FiberRpcError("send_payment", refusal));
    renderCard(readySet(), node, vi.fn(), 20);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    expect((await screen.findByRole("alert")).textContent).toContain(refusal);
    expect((screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("a send answered 'already exists' waits for the key past the deadline", async () => {
    const store = fundedStore();
    const world = stubWorld({ view: readySet() });
    const key = await newKey();
    invoiceFor(world, store, 0, key);
    store.setStatus(key.hash, "Inflight");
    const node = new FakeNode(store, FAST);
    vi.spyOn(node, "pay").mockRejectedValue(new FiberRpcError("send_payment", "Payment session already exists"));
    renderCard(readySet(), node, vi.fn(), 20);
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    expect(screen.queryByRole("alert")).toBeNull();
    store.settle(key.hash, key.k);
    expect(await screen.findByRole("img", { name: "Cover art, full size" })).toBeTruthy();
  });

  it("a preview that keeps failing is tried at most 3 times and shows a placeholder", async () => {
    const world = stubWorld();
    world.files.set(previewUrl(0), Promise.resolve(json({ reason: "not_found" }, 404)));
    const { rerenderWith } = renderCard(readySet(), new FakeNode(fundedStore(), FAST));
    for (let n = 0; n < 10; n++) {
      rerenderWith(readySet()); // a fresh items array, as every poll brings
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    }
    expect(world.calls.filter((c) => c === `GET ${previewUrl(0)}`).length).toBeLessThanOrEqual(3);
    const tile = screen.getByRole("button", { name: "Cover option 1" });
    expect(within(tile).getByText("Preview unavailable")).toBeTruthy();
    fireEvent.click(tile);
    expect((unlockButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("a cover settled since the last view refreshes and re-unlocks without paying or an error", async () => {
    const store = fundedStore();
    const key = await newKey();
    const settled = readySet(item(0, "settled", key.hash));
    const world = stubWorld({ view: readySet() });
    world.invoice.push(() => { world.view = settled; return json({ reason: "not_ready" }, 409); });
    world.files.set(blobUrl(0), key.blob);
    store.settle(key.hash, key.k);
    const node = new FakeNode(store, FAST);
    const pay = vi.spyOn(node, "pay");
    let rerender: (c: CoverSet | null) => void = () => {};
    const onChanged = vi.fn(() => rerender(world.view)); // what Job's refreshed poll does
    const r = renderCard(readySet(), node, onChanged);
    rerender = r.rerenderWith;
    fireEvent.click(screen.getByRole("button", { name: "Cover option 1" }));
    fireEvent.click(unlockButton());
    expect(await screen.findByRole("img", { name: "Cover art, full size" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onChanged).toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
  });

  it("aborts fetches and waits on unmount", async () => {
    const store = fundedStore();
    const key = await newKey();
    const settled = readySet(item(1, "settled", key.hash));
    const preview = deferred<Response>();
    const files = new Map<string, Uint8Array | Promise<Response>>([[previewUrl(0), preview.promise]]);
    const world = stubWorld({ view: settled, files });
    store.setStatus(key.hash, "Inflight"); // the key never comes while mounted
    const node = new FakeNode(store, FAST);
    let waitSignal: AbortSignal | undefined;
    const realWait = node.waitPreimage.bind(node);
    vi.spyOn(node, "waitPreimage").mockImplementation((h, s) => { waitSignal = s; return realWait(h, s); });
    const { unmount } = renderCard(settled, node);
    await waitFor(() => expect(world.signals.get(previewUrl(0))).toBeDefined());
    await waitFor(() => expect(waitSignal).toBeDefined());
    const made = created.length;
    unmount();
    expect(world.signals.get(previewUrl(0))!.aborted).toBe(true);
    expect(waitSignal!.aborted).toBe(true);
    preview.resolve(new Response(new Uint8Array([1, 2, 3])));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(created).toHaveLength(made);
    expect(revoked).toHaveLength(made);
  });
});
