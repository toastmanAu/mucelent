import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrokerUnavailableError, DraftFailedError, DraftLimitError, DraftTimeoutError, NotFoundError,
  ProviderError, TextTooLongError, UnsupportedKindError, FiberUnavailableError, NoCreditsError, NotSettledError, ProviderClient, ProviderHttpError,
  ProviderProtocolError, QueueFullError, TooManyOpenError, getSessionId, OpenLimitError, ProviderBusyError,
  CoverLimitError, CoversUnavailableError, NotReadyError,
} from "./provider";

const BASE = "https://prov.example";
const INFO = {
  id: "p1", name: "Prov", price_shannons: 100, allowance: 5, costs: { song: 3, lyrics: 1 },
  kinds: ["song"], fnn_pubkey: "02ab", fnn_ws_addr: "/ip4/1.2.3.4/tcp/8228/ws", queue_eta_s: 12,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function mockFetch(res: Response | (() => Response)) {
  const f = vi.fn(async (_u: unknown, _i?: unknown) => (typeof res === "function" ? res() : res));
  vi.stubGlobal("fetch", f);
  return f;
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); sessionStorage.clear(); });

describe("ProviderClient", () => {
  it("parses info", async () => {
    mockFetch(json(INFO));
    const i = await new ProviderClient(BASE).info();
    expect(i.priceShannons).toBe(100);
    expect(i.queueEtaS).toBe(12);
    expect(i.costs.song).toBe(3);
  });

  it("accepts null queue_eta_s and fnn fields", async () => {
    mockFetch(json({ ...INFO, queue_eta_s: null, fnn_pubkey: null }));
    const i = await new ProviderClient(BASE).info();
    expect(i.queueEtaS).toBeNull();
    expect(i.fnnPubkey).toBeNull();
  });

  it("reads fnn_p2p_addr (a plain TCP address for a listener's own node); absent or null is null", async () => {
    mockFetch(json({ ...INFO, fnn_p2p_addr: "/ip4/1.2.3.4/tcp/8228/p2p/QmX" }));
    expect((await new ProviderClient(BASE).info()).fnnP2pAddr).toBe("/ip4/1.2.3.4/tcp/8228/p2p/QmX");
    mockFetch(json(INFO));
    expect((await new ProviderClient(BASE).info()).fnnP2pAddr).toBeNull();
    mockFetch(json({ ...INFO, fnn_p2p_addr: null }));
    expect((await new ProviderClient(BASE).info()).fnnP2pAddr).toBeNull();
  });

  it("503 queue_full carries queue_eta_s", async () => {
    mockFetch(json({ reason: "queue_full", queue_eta_s: 900 }, 503));
    const e = await new ProviderClient(BASE).createRequest({ idea: "a", kind: "song", lyrics: "", style: "x" })
      .catch((x) => x);
    expect(e).toBeInstanceOf(QueueFullError);
    expect(e.queueEtaS).toBe(900);
  });

  it("maps 429 too_many_open and 502 fiber_unavailable", async () => {
    const c = new ProviderClient(BASE);
    const req = { idea: "a", kind: "song" as const, lyrics: "", style: "x" };
    mockFetch(json({ reason: "too_many_open" }, 429));
    await expect(c.createRequest(req)).rejects.toBeInstanceOf(TooManyOpenError);
    mockFetch(json({ reason: "fiber_unavailable" }, 502));
    await expect(c.createRequest(req)).rejects.toBeInstanceOf(FiberUnavailableError);
  });

  it("402 becomes NoCreditsError, 409 NotSettledError", async () => {
    const c = new ProviderClient(BASE);
    mockFetch(json({ reason: "no_credits" }, 402));
    await expect(c.iterate("r1", "song")).rejects.toBeInstanceOf(NoCreditsError);
    mockFetch(json({ reason: "not_settled", state: "invoiced" }, 409));
    await expect(c.iterate("r1", "song")).rejects.toBeInstanceOf(NotSettledError);
  });

  it("other statuses become ProviderHttpError with status and reason", async () => {
    mockFetch(json({ reason: "draft_limit" }, 429));
    const e = await new ProviderClient(BASE).draft("i", "song", "s").catch((x) => x);
    expect(e).toBeInstanceOf(ProviderHttpError);
    expect(e.status).toBe(429);
    expect(e.reason).toBe("draft_limit");
    mockFetch(new Response("<html>boom</html>", { status: 500 }));
    const e2 = await new ProviderClient(BASE).info().catch((x) => x);
    expect(e2).toBeInstanceOf(ProviderHttpError);
    expect(e2.status).toBe(500);
  });

  it("draft posts idea, kind and session", async () => {
    const f = mockFetch(json({ lyrics: "[verse]\nhi", style: "pop" }));
    const d = await new ProviderClient(BASE).draft("an idea", "song", "sess-1");
    expect(d).toEqual({ lyrics: "[verse]\nhi", style: "pop" });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/drafts`);
    expect(JSON.parse(init.body as string)).toEqual({ idea: "an idea", kind: "song", session: "sess-1" });
  });

  it("draft sends a chosen style, and no style field when none is given", async () => {
    const f = mockFetch(json({ lyrics: "[verse]\nhi", style: "synthwave, nostalgic" }));
    await new ProviderClient(BASE).draft("an idea", "song", "sess-1", undefined, "synthwave, nostalgic");
    const body = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body).toEqual({ idea: "an idea", kind: "song", session: "sess-1", style: "synthwave, nostalgic" });
    const g = mockFetch(json({ lyrics: "", style: "pop" }));
    await new ProviderClient(BASE).draft("an idea", "instrumental", "s", undefined, "");
    expect(Object.keys(JSON.parse((g.mock.calls[0] as [string, RequestInit])[1].body as string))).not.toContain("style");
  });

  it("createRequest returns camelCase fields", async () => {
    mockFetch(json({ id: "r1", invoice_address: "fibt1abc", payment_hash: "0x" + "ab".repeat(32), amount_shannons: 100 }));
    const r = await new ProviderClient(BASE).createRequest({ idea: "a", kind: "song", lyrics: "", style: "x" });
    expect(r).toEqual({ id: "r1", invoiceAddress: "fibt1abc", paymentHash: "0x" + "ab".repeat(32), amountShannons: 100 });
  });

  it("getRequest resolves relative URLs and keeps absolute http(s)", async () => {
    mockFetch(json({
      state: "ready", credits_left: 4, queue_position: null, eta_s: null,
      iterations: [{ n: 0, kind: "song", lyrics: "l", style: "s", preview_url: "/files/p.mp3",
        blob_url: "https://other.example/files/b.bin", audio_url: null, pending: false, failed: false }],
    }));
    const r = await new ProviderClient(BASE).getRequest("r1");
    expect(r.iterations[0]?.previewUrl).toBe(`${BASE}/files/p.mp3`);
    expect(r.iterations[0]?.blobUrl).toBe("https://other.example/files/b.bin");
    expect(r.iterations[0]?.audioUrl).toBeNull();
    expect(r.creditsLeft).toBe(4);
  });

  it("malformed body throws ProviderProtocolError", async () => {
    const c = new ProviderClient(BASE);
    mockFetch(json({ id: "p1" }));
    await expect(c.info()).rejects.toBeInstanceOf(ProviderProtocolError);
    mockFetch(new Response("not json", { status: 200 }));
    await expect(c.info()).rejects.toBeInstanceOf(ProviderProtocolError);
    mockFetch(json({ state: "ready", credits_left: "4", iterations: [] }));
    await expect(c.getRequest("r1")).rejects.toBeInstanceOf(ProviderProtocolError);
  });

  it("rejects javascript: and data: URLs in responses", async () => {
    const it0 = (preview_url: string) => ({
      state: "ready", credits_left: 1, queue_position: null, eta_s: null,
      iterations: [{ n: 0, kind: "song", lyrics: "", style: "", preview_url, blob_url: null,
        audio_url: null, pending: false, failed: false }],
    });
    const c = new ProviderClient(BASE);
    mockFetch(json(it0("javascript:alert(1)")));
    await expect(c.getRequest("r1")).rejects.toBeInstanceOf(ProviderProtocolError);
    mockFetch(json(it0("data:audio/mpeg;base64,AAAA")));
    await expect(c.getRequest("r1")).rejects.toBeInstanceOf(ProviderProtocolError);
  });

  it("iterate sends only provided fields and returns n and credits", async () => {
    const f = mockFetch(json({ n: 2, credits_left: 3 }));
    const r = await new ProviderClient(BASE).iterate("r 1", "lyrics", { instruction: "shorter" });
    expect(r).toEqual({ n: 2, creditsLeft: 3 });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/requests/r%201/iterations`);
    expect(JSON.parse(init.body as string)).toEqual({ action: "lyrics", instruction: "shorter" });
  });

  it("fetchBytes resolves relative URLs and returns bytes", async () => {
    const f = mockFetch(() => new Response(new Uint8Array([1, 2, 3])));
    const b = await new ProviderClient(BASE).fetchBytes("/files/x.bin");
    expect([...b]).toEqual([1, 2, 3]);
    expect(f.mock.calls[0]?.[0]).toBe(`${BASE}/files/x.bin`);
  });

  it("fetchBytes refuses non-http(s) URLs and maps http errors", async () => {
    const c = new ProviderClient(BASE);
    mockFetch(new Response("x"));
    await expect(c.fetchBytes("javascript:alert(1)")).rejects.toBeInstanceOf(ProviderProtocolError);
    mockFetch(new Response("nope", { status: 404 }));
    await expect(c.fetchBytes("/files/x.bin")).rejects.toBeInstanceOf(ProviderHttpError);
  });

  it("aborts after 15 s (120 s for bytes)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(init.signal?.reason))));
    const c = new ProviderClient(BASE);
    const p = c.info().catch((e) => e);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await p).toBeInstanceOf(Error);
    let settled = false;
    const q = c.fetchBytes("/files/x").catch((e) => e).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60_100);
    await q;
    expect(settled).toBe(true);
  });
});

describe("draft timeout", () => {
  afterEach(() => vi.useRealTimers());
  it("outlasts the provider's 90 s draft deadline but gives up before Cloudflare's ~100 s 524 would matter", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(init.signal?.reason))));
    let settled = false;
    const p = new ProviderClient(BASE).draft("rain", "song", "s1").catch((e) => e).then((e) => { settled = true; return e; });
    await vi.advanceTimersByTimeAsync(95_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(16_000); // 111 s
    expect(await p).toBeInstanceOf(Error);
  });
});

describe("cover art", () => {
  const H = "0x" + "Ab".repeat(32);
  const view = (covers: unknown) => ({
    state: "settled", credits_left: 4, queue_position: null, eta_s: null, iterations: [],
    ...(covers === undefined ? {} : { covers }),
  });
  const item = (extra: Record<string, unknown> = {}) => ({
    index: 0, state: "ready", preview_url: `${BASE}/files/${"a".repeat(32)}-c0-preview.jpg`,
    payment_hash: null, blob_url: null, ...extra,
  });

  it("info reads cover_price_shannons as a bigint; absent is 0n", async () => {
    mockFetch(json({ ...INFO, cover_price_shannons: 200_000_000 }));
    expect((await new ProviderClient(BASE).info()).coverPriceShannons).toBe(200_000_000n);
    mockFetch(json(INFO));
    expect((await new ProviderClient(BASE).info()).coverPriceShannons).toBe(0n);
    mockFetch(json({ ...INFO, cover_price_shannons: -1 }));
    await expect(new ProviderClient(BASE).info()).rejects.toBeInstanceOf(ProviderProtocolError);
  });

  it("info reads song_engine; an older provider without it ran YuE2", async () => {
    mockFetch(json({ ...INFO, song_engine: "ace" }));
    expect((await new ProviderClient(BASE).info()).songEngine).toBe("ace");
    mockFetch(json(INFO));
    expect((await new ProviderClient(BASE).info()).songEngine).toBe("yue2");
    mockFetch(json({ ...INFO, song_engine: 7 }));
    await expect(new ProviderClient(BASE).info()).rejects.toBeInstanceOf(ProviderProtocolError);
  });

  it("a view without covers (an older provider) or with null covers parses as null", async () => {
    mockFetch(json(view(undefined)));
    expect((await new ProviderClient(BASE).getRequest("r1")).covers).toBeNull();
    mockFetch(json(view(null)));
    expect((await new ProviderClient(BASE).getRequest("r1")).covers).toBeNull();
  });

  it("parses a cover set: absolute URLs kept, hashes lowercased, price as bigint", async () => {
    mockFetch(json(view({ state: "ready", price_shannons: 200_000_000, items: [
      item(),
      item({ index: 1, state: "invoiced", payment_hash: H, blob_url: `${BASE}/files/${"a".repeat(32)}-c1.muc` }),
    ] })));
    const c = (await new ProviderClient(BASE).getRequest("r1")).covers!;
    expect(c.state).toBe("ready");
    expect(c.priceShannons).toBe(200_000_000n);
    expect(c.items[0]).toEqual({ index: 0, state: "ready", previewUrl: `${BASE}/files/${"a".repeat(32)}-c0-preview.jpg`, paymentHash: null, blobUrl: null });
    expect(c.items[1]).toMatchObject({ index: 1, state: "invoiced", paymentHash: H.toLowerCase(), blobUrl: `${BASE}/files/${"a".repeat(32)}-c1.muc` });
    mockFetch(json(view({ state: "none", price_shannons: 200_000_000, items: [] })));
    expect((await new ProviderClient(BASE).getRequest("r1")).covers).toEqual({ state: "none", priceShannons: 200_000_000n, items: [] });
  });

  it("a malformed covers object never breaks the song view: covers parse as null, the rest as before", async () => {
    const bad = [
      { state: "baking", price_shannons: 1, items: [] },
      { state: "ready", price_shannons: 1, items: [item({ state: "paid" })] },
      { state: "ready", price_shannons: 1, items: [item({ index: 4 })] },
      { state: "ready", price_shannons: 1.5, items: [] },
      { state: "ready", price_shannons: 1, items: [item({ state: "invoiced", payment_hash: "0x12", blob_url: `${BASE}/b.muc` })] },
      { state: "ready", price_shannons: 1, items: [item({ state: "settled", payment_hash: H, blob_url: null })] },
      { state: "ready", price_shannons: 1, items: [item({ preview_url: "javascript:alert(1)" })] },
      { state: "ready", price_shannons: 1, items: [item({ preview_url: null })] },
    ];
    for (const covers of bad) {
      mockFetch(json(view(covers)));
      const r = await new ProviderClient(BASE).getRequest("r1");
      expect(r.covers, JSON.stringify(covers)).toBeNull();
      expect(r).toMatchObject({ state: "settled", creditsLeft: 4, queuePosition: null, etaS: null, iterations: [] });
      // The strict parser still refuses the same body when it is the whole answer.
      mockFetch(json(covers));
      await expect(new ProviderClient(BASE).startCovers("r1"), JSON.stringify(covers)).rejects.toBeInstanceOf(ProviderProtocolError);
    }
    // A broken song field is still a protocol error, covers or not.
    mockFetch(json({ ...view({ state: "none", price_shannons: 1, items: [] }), credits_left: "4" }));
    await expect(new ProviderClient(BASE).getRequest("r1")).rejects.toBeInstanceOf(ProviderProtocolError);
  });

  it("startCovers POSTs to the set and returns it", async () => {
    const f = mockFetch(json({ state: "making", price_shannons: 200_000_000, items: [] }));
    const c = await new ProviderClient(BASE).startCovers("r 1");
    expect(c).toEqual({ state: "making", priceShannons: 200_000_000n, items: [] });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/requests/r%201/covers`);
    expect(init.method).toBe("POST");
  });

  it("coverInvoice POSTs for one option and returns the invoice, hash and amount", async () => {
    const f = mockFetch(json({ invoice_address: "fibt1cover", payment_hash: H, amount_shannons: 200_000_000 }));
    const inv = await new ProviderClient(BASE).coverInvoice("r1", 2);
    expect(inv).toEqual({ invoice: "fibt1cover", paymentHash: H.toLowerCase(), amountShannons: 200_000_000n });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/requests/r1/covers/2/invoice`);
    expect(init.method).toBe("POST");
    mockFetch(json({ invoice_address: "fibt1cover", payment_hash: "nope", amount_shannons: 1 }));
    await expect(new ProviderClient(BASE).coverInvoice("r1", 2)).rejects.toBeInstanceOf(ProviderProtocolError);
    mockFetch(json({ reason: "fiber_unavailable" }, 502));
    await expect(new ProviderClient(BASE).coverInvoice("r1", 2)).rejects.toBeInstanceOf(FiberUnavailableError);
  });
});

describe("typed errors for every provider reason", () => {
  const table: [number, string, new (...a: never[]) => ProviderError][] = [
    [400, "unsupported_kind", UnsupportedKindError],
    [400, "text_too_long", TextTooLongError],
    [402, "no_credits", NoCreditsError],
    [404, "not_found", NotFoundError],
    [409, "not_settled", NotSettledError],
    [409, "not_ready", NotReadyError],
    [409, "covers_unavailable", CoversUnavailableError],
    [429, "cover_limit", CoverLimitError],
    [429, "draft_limit", DraftLimitError],
    [429, "too_many_open", TooManyOpenError],
    [429, "open_limit", OpenLimitError],
    [503, "busy", ProviderBusyError],
    [502, "broker_unavailable", BrokerUnavailableError],
    [502, "draft_failed", DraftFailedError],
    [502, "fiber_unavailable", FiberUnavailableError],
    [503, "broker_unavailable", BrokerUnavailableError],
    [503, "queue_full", QueueFullError],
    [504, "draft_timeout", DraftTimeoutError],
  ];
  it("text_too_long carries the engine's limit", async () => {
    mockFetch(json({ reason: "text_too_long", max_chars: 4096 }, 400));
    const e = await new ProviderClient(BASE).getRequest("r1").catch((x) => x);
    expect(e).toBeInstanceOf(TextTooLongError);
    expect(e.maxChars).toBe(4096);
  });
  it.each(table)("%i %s", async (status, reason, cls) => {
    mockFetch(json({ reason, queue_eta_s: 7 }, status));
    const e = await new ProviderClient(BASE).getRequest("r1").catch((x) => x);
    expect(e).toBeInstanceOf(cls);
    expect(e).toBeInstanceOf(ProviderHttpError);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.status).toBe(status);
    expect(e.reason).toBe(reason);
  });

  it("an unknown reason stays a plain ProviderHttpError", async () => {
    mockFetch(json({ reason: "weird" }, 429));
    const e = await new ProviderClient(BASE).info().catch((x) => x);
    expect(e.constructor).toBe(ProviderHttpError);
    expect(e.reason).toBe("weird");
  });
});

describe("timeouts and cancellation", () => {
  const hangingBody = () => {
    const r = new Response("x");
    vi.spyOn(r, "json").mockImplementation(() => new Promise(() => {}));
    vi.spyOn(r, "arrayBuffer").mockImplementation(() => new Promise(() => {}));
    return r;
  };
  it("a body that never completes does not hang forever (json)", async () => {
    vi.useFakeTimers();
    mockFetch(hangingBody);
    // the stalled body read must be cut off by the timeout
    const p = new ProviderClient(BASE).info().then(() => "resolved", () => "rejected");
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await Promise.race([p, Promise.resolve("pending")])).toBe("rejected");
  });
  it("a caller signal aborts the request", async () => {
    vi.stubGlobal("fetch", (_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(init.signal?.reason))));
    const ctl = new AbortController();
    const p = new ProviderClient(BASE).getRequest("r1", ctl.signal).catch((e) => e);
    ctl.abort(new Error("unmounted"));
    expect((await p).message).toBe("unmounted");
  });
});

describe("getSessionId", () => {
  it("is generated once and stored in sessionStorage", () => {
    const a = getSessionId();
    expect(a.length).toBeGreaterThanOrEqual(16);
    expect(getSessionId()).toBe(a);
    expect(sessionStorage.getItem("mucelent.session")).toBe(a);
  });
});
