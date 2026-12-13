import { describe, expect, it } from "vitest";
import type { RequestView } from "../api/provider";
import {
  affordable, checkInvoice, draftProvider, formatEta, jobPhase, parseDirectory, songTitle, startScreen, unavailable,
  type ProviderEntry,
} from "./flow";

const H = "0x" + "ab".repeat(32);
const info = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, price_shannons: 2e9, allowance: 10, costs: { song: 3, instrumental: 2, lyrics: 1 }, kinds: ["song"],
  fnn_pubkey: "02" + "11".repeat(32), fnn_ws_addr: "/ip4/1.2.3.4/tcp/1/ws/p2p/QmPeer", queue_eta_s: 0,
  url: `https://${id}.example`, online: true, ...extra,
});

const view = (state: string, it0: Partial<RequestView["iterations"][number]> = {}): RequestView => ({
  state, creditsLeft: 10, queuePosition: null, etaS: null,
  iterations: [{ n: 0, kind: "song", lyrics: "", style: "s", previewUrl: null, blobUrl: null, audioUrl: null, pending: true, failed: false, ...it0 }], covers: null,
});

describe("parseDirectory", () => {
  it("keeps valid entries and drops malformed or non-http ones", () => {
    const list = [info("a"), { ...info("b"), name: 3 }, { ...info("c"), url: "javascript:alert(1)" }, null, info("d", { online: false })];
    const out = parseDirectory(list);
    expect(out.map((e) => e.info.id)).toEqual(["a", "d"]);
    expect(out[1]!.online).toBe(false);
    expect(parseDirectory({})).toEqual([]);
  });
});

describe("draftProvider", () => {
  it("picks the first online provider that supports the kind", () => {
    const entries = parseDirectory([info("off", { online: false, kinds: ["instrumental"] }), info("song"), info("inst", { kinds: ["instrumental"] })]);
    expect(draftProvider(entries, "instrumental")?.info.id).toBe("inst");
    expect(draftProvider(entries, "song")?.info.id).toBe("song");
    expect(draftProvider([], "song")).toBeNull();
    // A provider that said draft_limit is skipped for the rest of the session.
    expect(draftProvider(entries, "song", new Set(["https://song.example"]))).toBeNull();
  });
});

describe("unavailable", () => {
  const [ok, off, inst, nofiber] = parseDirectory([
    info("ok"), info("off", { online: false }), info("inst", { kinds: ["instrumental"] }), info("nf", { fnn_pubkey: null }),
  ]) as [ProviderEntry, ProviderEntry, ProviderEntry, ProviderEntry];
  it("explains why a card is disabled", () => {
    expect(unavailable(ok, "song", new Set())).toBeNull();
    expect(unavailable(ok, "song", new Set([ok.url]))).toBe("queue_full");
    expect(unavailable(off, "song", new Set())).toBe("offline");
    expect(unavailable(inst, "song", new Set())).toBe("kind");
    expect(unavailable(nofiber, "song", new Set())).toBe("no_fiber");
  });
});

describe("startScreen", () => {
  const row = (id: string) => ({ providerUrl: "https://p", requestId: id, paymentHash: H, invoice: "inv", createdAt: 1, done: false, unlocked: false, paidVia: "browser" as const, byoUrl: null });
  it("starts fresh, resumes one, or lists several", () => {
    expect(startScreen([])).toEqual({ kind: "idea" });
    expect(startScreen([row("a")])).toEqual({ kind: "job", job: { providerUrl: "https://p", requestId: "a", paymentHash: H, paidVia: "browser", byoUrl: null } });
    const byo = startScreen([{ ...row("b"), paidVia: "byo", byoUrl: "http://127.0.0.1:8227" }]);
    expect(byo.kind === "job" && byo.job).toMatchObject({ paidVia: "byo", byoUrl: "http://127.0.0.1:8227" });
    const s = startScreen([row("a"), row("b")]);
    expect(s.kind === "resume" && s.jobs.map((j) => j.requestId)).toEqual(["a", "b"]);
  });
  it("an unlocked song never auto-opens: the app starts on the Your songs list", () => {
    const s = startScreen([{ ...row("a"), unlocked: true }]);
    expect(s.kind === "resume" && s.jobs.map((j) => j.requestId)).toEqual(["a"]);
    const several = startScreen([{ ...row("a"), unlocked: true }, row("b")]);
    expect(several.kind).toBe("resume");
  });
  it("carries a stored title into the job", () => {
    const s = startScreen([{ ...row("a"), title: "A night drive" }]);
    expect(s.kind === "job" && s.job.title).toBe("A night drive");
  });
  it("never carries the invoice or anything else into a job", () => {
    const s = startScreen([{ ...row("a"), preimage: "0xsecret" } as never]);
    expect(s.kind === "job" && Object.keys(s.job).sort()).toEqual(["byoUrl", "paidVia", "paymentHash", "providerUrl", "requestId"]);
  });
});

describe("songTitle", () => {
  it("is the idea's first line, on one line, cut at 60 characters", () => {
    expect(songTitle("  A night   drive\nthrough the city ")).toBe("A night drive");
    expect(songTitle("")).toBe("");
    const long = songTitle("word ".repeat(40));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
  });
  it("never cuts an emoji in half", () => {
    const t = songTitle("x".repeat(58) + "🎵🎵🎵");
    expect(t).toBe("x".repeat(58) + "🎵…");
  });
});

describe("checkInvoice", () => {
  const inv = { paymentHash: H, amountShannons: 2_000_000_000n, currency: "Fibt" };
  it("accepts only the advertised amount, in Fibt, for the right hash", () => {
    expect(checkInvoice(inv, 2e9, 2e9, H)).toEqual({ ok: true, amount: 2_000_000_000n });
    expect(checkInvoice(inv, 2e9, 2e9, H.toUpperCase().replace("0X", "0x"))).toMatchObject({ ok: true });
  });
  it("refuses a mismatch with the created amount, the advertised price, the currency or the hash", () => {
    expect(checkInvoice(inv, 3e9, 2e9, H).ok).toBe(false);
    expect(checkInvoice(inv, 2e9, 1.2e9, H).ok).toBe(false);
    expect(checkInvoice({ ...inv, amountShannons: 3_000_000_000n }, 3e9, 2e9, H).ok).toBe(false);
    expect(checkInvoice({ ...inv, currency: "Fibb" }, 2e9, 2e9, H).ok).toBe(false);
    expect(checkInvoice(inv, 2e9, 2e9, "0x" + "cd".repeat(32)).ok).toBe(false);
    expect(checkInvoice({ ...inv, amountShannons: 0n }, 0, 0, H).ok).toBe(false);
    expect(checkInvoice(inv, 2.5, 2.5, H).ok).toBe(false);
  });
});

describe("jobPhase", () => {
  const waiting = { status: "waiting" } as const;
  it("trusts the node for unlock and refund, whatever the provider says", () => {
    expect(jobPhase(view("rendering"), { status: "Success", preimage: new Uint8Array(32) })).toBe("unlocked");
    expect(jobPhase(view("settled"), { status: "Failed", error: "x" })).toBe("refunded");
    // A wrong or missing preimage is not a refund and must never be reported as one.
    expect(jobPhase(view("settled"), { status: "Failed", error: "x", badPreimage: true })).toBe("bad_key");
    // A provider claiming cancelled is not a refund until the node says so.
    expect(jobPhase(view("cancelled"), waiting)).toBe("cancelled");
    expect(jobPhase(view("expired"), waiting)).toBe("cancelled");
  });
  it("follows the render while the key is not out", () => {
    expect(jobPhase(null, waiting)).toBe("rendering");
    expect(jobPhase(view("invoiced"), waiting)).toBe("awaiting_payment");
    expect(jobPhase(view("rendering"), waiting)).toBe("rendering");
    expect(jobPhase(view("ready", { previewUrl: "https://p/files/x-0-preview.ogg" }), waiting)).toBe("preview");
  });
});

describe("affordable", () => {
  const costs = { song: 3, instrumental: 2, lyrics: 1 };
  it("disables actions that cost more than what is left, or once credits are exhausted", () => {
    expect(affordable(costs, 10, "song", false)).toBe(true);
    expect(affordable(costs, 3, "song", false)).toBe(true);
    expect(affordable(costs, 2, "song", false)).toBe(false);
    expect(affordable(costs, 2, "lyrics", false)).toBe(true);
    expect(affordable(costs, 10, "lyrics", true)).toBe(false);
    expect(affordable({}, 10, "song", false)).toBe(false);
  });
});

describe("formatEta", () => {
  it("rounds to minutes", () => {
    expect(formatEta(240)).toBe("about 4 min");
    expect(formatEta(20)).toBe("under a minute");
    expect(formatEta(null)).toBeNull();
    expect(formatEta(-1)).toBeNull();
  });
});
