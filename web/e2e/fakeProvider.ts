// An in-process fake of provider/mucelent_provider/service.py for the Playwright e2e, plus the
// slice of "the Fiber network" the e2e node needs (invoice decode, send, payment status).
//
// It follows the real provider's behaviour, not a simplified idea of it:
// - request states: invoiced -> paid_held -> rendering -> ready -> settled, or cancelled/expired;
// - iteration 0 is pending in invoiced/paid_held/rendering/ready and failed in cancelled/expired;
//   it gets preview_url + blob_url at "ready" and never an audio_url;
// - iterations n > 0 exist only after settle, cost credits up front (refunded if they fail),
//   and get preview_url + audio_url (plain audio) when their job is done; a lyrics iteration is
//   recorded with empty lyrics/style and filled in when done;
// - queue_position/eta_s are reported only while a job is queued or running;
// - error bodies are {reason} with the same statuses as the real service.
// The hold invoice is settled only after the blob is attached and decrypts with K; a failed
// render cancels it. K never leaves the fake except through the network's get_payment after settle.
// Cover art follows provider/mucelent_provider/covers.py: a free set of four previews after settle
// (none -> making -> ready, or failed, and unavailable after a second failure), then one 2 CKB hold
// invoice per option, POSTed idempotently, settled once its blob decrypts with that option's K.

import { createHash, randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";

type State = "invoiced" | "paid_held" | "rendering" | "ready" | "settled" | "cancelled" | "expired";
type Action = "song" | "instrumental" | "lyrics";

export interface FakeProviderConfig {
  id: string;
  name: string;
  priceShannons: number;
  kinds: ("song" | "instrumental")[];
  allowance?: number;
  costs?: Partial<Record<Action, number>>;
  online?: boolean;
  queueEtaS?: number;
  maxQueueEtaS?: number;
  /** Price of one full-size cover; 0 or absent means covers are off. */
  coverPriceShannons?: number;
}

interface Iter {
  n: number; kind: string; lyrics: string; style: string;
  preview: string | null; blob: string | null; plain: string | null;
  pending: boolean; failed: boolean;
}
interface Req {
  id: string; idea: string; kind: "song" | "instrumental"; lyrics: string; style: string;
  state: State; k: Uint8Array; paymentHash: string; credits: number; iterations: Iter[];
  queuePosition: number | null; etaS: number | null;
  covers: Covers;
}
interface CoverOpt { state: "ready" | "invoiced" | "settled"; k: Uint8Array | null; hash: string | null; invoice: string | null }
interface Covers { state: "none" | "making" | "ready" | "failed" | "unavailable"; failures: number; items: CoverOpt[] }
interface Payment { status: "Inflight" | "Success" | "Failed"; preimage?: string; error?: string }
interface Invoice { hash: string; amount: bigint; currency: string; provider: string }

const DRAFTS_PER_SESSION = 3;
const DEFAULT_COSTS: Record<Action, number> = { song: 3, instrumental: 2, lyrics: 1 };
const FILE_NAME = /^[0-9a-f]{32}-\d{1,4}(-preview)?\.(ogg|muc)$/;
const COVER_FILE = /^[0-9a-f]{32}-c[0-3](-preview\.jpg|\.muc)$/;
const HKDF_INFO = new TextEncoder().encode("mucelent/song/v1");

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const reason = (c: Context, status: number, r: string, extra: Record<string, unknown> = {}) =>
  c.json({ reason: r, ...extra }, status as 400);

/** A short, valid 8 kHz mono WAV tone, so the players have something real to play. */
function tone(seconds: number, hz: number): Uint8Array {
  const rate = 8000;
  const n = Math.floor(rate * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 6000), 44 + i * 2);
  return new Uint8Array(buf);
}

/** A small, valid solid-colour PNG (the fake's stand-in for a preview or a full-size cover). */
function png(size: number, rgb: [number, number, number]): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]));
}
const COVER_COLOURS: [number, number, number][] = [[200, 60, 90], [60, 140, 200], [90, 180, 90], [220, 170, 50]];

/** Same format as provider/mucelent_provider/crypto.py encrypt_song. */
async function encryptSong(k: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const s = globalThis.crypto.subtle;
  const base = await s.importKey("raw", k as BufferSource, "HKDF", false, ["deriveKey"]);
  const key = await s.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: HKDF_INFO },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const nonce = new Uint8Array(randomBytes(12));
  const ct = new Uint8Array(await s.encrypt({ name: "AES-GCM", iv: nonce }, key, plain as BufferSource));
  return new Uint8Array(Buffer.concat([Buffer.from("MUC1"), nonce, ct]));
}
async function decryptsWith(k: Uint8Array, blob: Uint8Array): Promise<boolean> {
  try {
    const s = globalThis.crypto.subtle;
    const base = await s.importKey("raw", k as BufferSource, "HKDF", false, ["deriveKey"]);
    const key = await s.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: HKDF_INFO },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    await s.decrypt({ name: "AES-GCM", iv: blob.slice(4, 16) as BufferSource }, key, blob.subarray(16) as BufferSource);
    return Buffer.from(blob.subarray(0, 4)).toString() === "MUC1";
  } catch {
    return false;
  }
}

/** Pydantic-like body check: object, no extra keys, typed and bounded fields. */
function body(raw: unknown, spec: Record<string, { type: "string"; min?: number; max: number; optional?: boolean; oneOf?: string[] }>, allowSeconds = false):
  Record<string, string | undefined> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => !(k in spec) && k !== "seconds")) return null;
  // the one numeric field: an instrumental's length, 30 to 300 whole seconds
  const secs = o["seconds"];
  if (secs !== undefined && (!allowSeconds || o["kind"] !== "instrumental" || !Number.isInteger(secs) || (secs as number) < 30 || (secs as number) > 300)) return null;
  const out: Record<string, string | undefined> = {};
  for (const [k, s] of Object.entries(spec)) {
    const v = o[k];
    if (v === undefined || v === null) {
      if (!s.optional) return null;
      continue;
    }
    if (typeof v !== "string" || v.length < (s.min ?? 0) || v.length > s.max) return null;
    if (s.oneOf && !s.oneOf.includes(v)) return null;
    out[k] = v;
  }
  return out;
}

class FakeProvider {
  readonly requests = new Map<string, Req>();
  readonly drafts = new Map<string, number>();
  readonly files = new Map<string, Uint8Array>();
  /** Plain full-size covers: like the provider's .work directory, never served. */
  readonly coverPlain = new Map<string, Uint8Array>();
  queueFull = false;
  readonly pendingSettle = new Map<string, () => Promise<void>>();
  readonly pendingFinalize = new Map<string, () => void>();
  readonly costs: Record<Action, number>;
  readonly allowance: number;
  readonly pubkey: string;
  readonly wsAddr: string;

  constructor(readonly cfg: FakeProviderConfig, readonly net: FakeNetwork, index: number) {
    this.costs = { ...DEFAULT_COSTS, ...cfg.costs };
    this.allowance = cfg.allowance ?? 10;
    this.pubkey = "02" + createHash("sha256").update(cfg.id).digest("hex");
    // A ws multiaddr the node accepts: /ip4/.../tcp/.../ws/p2p/<base58 id>
    this.wsAddr = `/ip4/127.0.0.1/tcp/${8230 + index}/ws/p2p/QmFakePeer${cfg.id.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "x").padEnd(36, "z")}`;
  }

  get base(): string {
    return `${this.net.url}/p/${this.cfg.id}`;
  }

  info() {
    return {
      id: this.cfg.id, name: this.cfg.name, price_shannons: this.cfg.priceShannons, allowance: this.allowance,
      costs: this.costs, kinds: this.cfg.kinds, fnn_pubkey: this.pubkey, fnn_ws_addr: this.wsAddr,
      queue_eta_s: this.queueFull ? (this.cfg.maxQueueEtaS ?? 1800) + 600 : (this.cfg.queueEtaS ?? 120),
      cover_price_shannons: this.coverPrice,
    };
  }

  get coverPrice(): number {
    return this.cfg.coverPriceShannons ?? 0;
  }

  coversView(r: Req) {
    if (this.coverPrice === 0) return null;
    const url = (name: string) => `${this.base}/files/${name}`;
    const c = r.covers;
    return {
      state: c.state, price_shannons: this.coverPrice,
      items: c.state !== "ready" ? [] : c.items.map((o, i) => ({
        index: i, state: o.state, preview_url: url(`${r.id}-c${i}-preview.jpg`),
        payment_hash: o.state === "ready" ? null : o.hash, blob_url: o.state === "ready" ? null : url(`${r.id}-c${i}.muc`),
      })),
    };
  }

  /** The cover job finished (or failed): four previews and four plain full-size images. */
  finishCovers(r: Req): void {
    if (r.covers.state !== "making") return;
    if (this.net.coversFail > 0) {
      this.net.coversFail--;
      r.covers.failures++;
      r.covers.state = r.covers.failures >= 2 ? "unavailable" : "failed";
      return;
    }
    for (let i = 0; i < 4; i++) {
      this.files.set(`${r.id}-c${i}-preview.jpg`, png(32, COVER_COLOURS[i]!));
      this.coverPlain.set(`${r.id}-${i}`, png(64, COVER_COLOURS[i]!));
    }
    r.covers.items = [0, 1, 2, 3].map(() => ({ state: "ready", k: null, hash: null, invoice: null }));
    r.covers.state = "ready";
  }

  /** A cover's hold invoice was paid: settle it, but only if its blob decrypts with its K. */
  coverReceived(r: Req, i: number): void {
    const o = r.covers.items[i]!;
    setTimeout(() => {
      void (async () => {
        if (o.state !== "invoiced" || !o.k || !o.hash) return;
        if (!(await decryptsWith(o.k, this.files.get(`${r.id}-c${i}.muc`)!))) return;
        this.net.payments.set(o.hash, { status: "Success", preimage: "0x" + hex(o.k) });
        o.state = "settled";
      })();
    }, this.net.coverSettleMs);
  }

  view(r: Req) {
    const url = (name: string | null) => (name === null ? null : `${this.base}/files/${name}`);
    const active = r.state === "rendering" || r.iterations.some((i) => i.n > 0 && i.pending);
    return {
      state: r.state, credits_left: r.credits,
      queue_position: active ? r.queuePosition : null, eta_s: active ? r.etaS : null,
      covers: this.coversView(r),
      iterations: r.iterations.map((it) => ({
        n: it.n, kind: it.kind, lyrics: it.lyrics, style: it.style,
        preview_url: url(it.preview), blob_url: url(it.blob), audio_url: url(it.plain),
        pending: it.n === 0 ? ["invoiced", "paid_held", "rendering", "ready"].includes(r.state) : it.pending,
        failed: it.n === 0 ? ["cancelled", "expired"].includes(r.state) : it.failed,
      })),
    };
  }

  /**
   * The hold invoice reports Received: paid_held (no job yet, so no queue position), then on the
   * next loop tick the job is submitted and the request is rendering.
   */
  received(r: Req): void {
    if (r.state !== "invoiced") return;
    r.state = "paid_held";
    setTimeout(() => {
      if (r.state !== "paid_held") return;
      r.state = "rendering";
      r.queuePosition = 2;
      r.etaS = 240;
    }, this.net.tickMs);
  }

  /** The render finished: attach preview + blob, then settle (only if the blob decrypts with K). */
  async complete(r: Req, settleAfterMs: number | "manual"): Promise<void> {
    if (r.state !== "rendering" && r.state !== "paid_held") throw new Error(`cannot complete a request in state ${r.state}`);
    const preview = `${r.id}-0-preview.ogg`;
    const blob = `${r.id}-0.muc`;
    this.files.set(preview, tone(2, 440));
    this.files.set(blob, await encryptSong(r.k, tone(4, 523)));
    const it0 = r.iterations[0]!;
    it0.preview = preview;
    it0.blob = blob;
    r.state = "ready";
    r.queuePosition = null;
    r.etaS = null;
    // Same order as service.py _on_ready: rpc.settle first (the payer's node sees the preimage at
    // once), the transition to "settled" after. In between, iterations answer 409 not_settled.
    const settle = async () => {
      if (!(await decryptsWith(r.k, this.files.get(blob)!))) return; // never settle a bad blob
      this.net.payments.set(r.paymentHash, { status: "Success", preimage: "0x" + hex(r.k) });
      const transition = () => { if (r.state === "ready") r.state = "settled"; };
      if (this.net.settleLagMs === "manual") this.pendingFinalize.set(r.id, transition);
      else setTimeout(transition, this.net.settleLagMs);
    };
    if (settleAfterMs === "manual") this.pendingSettle.set(r.id, settle);
    else if (settleAfterMs <= 0) await settle();
    else setTimeout(() => void settle(), settleAfterMs);
  }

  /** The render failed: cancel the hold invoice; the payer's payment fails (is refunded). */
  fail(r: Req): void {
    if (!["invoiced", "paid_held", "rendering", "ready"].includes(r.state)) throw new Error(`cannot fail ${r.state}`);
    r.state = "cancelled";
    r.queuePosition = null;
    r.etaS = null;
    this.net.payments.set(r.paymentHash, { status: "Failed", error: "InvoiceCancelled" });
  }

  routes(app: Hono): void {
    const p = `/p/${this.cfg.id}`;
    app.get(`${p}/info`, (c) => c.json(this.info()));

    app.post(`${p}/drafts`, async (c) => {
      const b = body(await c.req.json().catch(() => null), {
        idea: { type: "string", min: 1, max: 2000 }, kind: { type: "string", max: 20, oneOf: ["song", "instrumental"] },
        session: { type: "string", min: 1, max: 128 },
        style: { type: "string", min: 1, max: 200, optional: true },
      }, true);
      if (!b) return c.json({ detail: "validation error" }, 422);
      if (!this.cfg.kinds.includes(b["kind"] as "song")) return reason(c, 400, "unsupported_kind");
      const preset = b["style"]?.trim(); // a chosen style preset comes back verbatim, like the real broker
      const used = this.drafts.get(b["session"]!) ?? 0;
      if (used >= DRAFTS_PER_SESSION) return reason(c, 429, "draft_limit");
      this.drafts.set(b["session"]!, used + 1);
      const idea = b["idea"]!;
      return c.json(b["kind"] === "song"
        ? { lyrics: `[verse]\nDraft ${used + 1} about ${idea}\nCity lights are humming low\n\n[chorus]\nStay awake, stay awake`, style: preset || "dream pop, female vocal, 96 bpm" }
        : { lyrics: "", style: preset ? `${preset}, draft ${used + 1}` : `ambient synth, slow pads, draft ${used + 1}` });
    });

    app.post(`${p}/requests`, async (c) => {
      const b = body(await c.req.json().catch(() => null), {
        idea: { type: "string", min: 1, max: 2000 }, kind: { type: "string", max: 20, oneOf: ["song", "instrumental"] },
        lyrics: { type: "string", max: 10_000, optional: true }, style: { type: "string", min: 1, max: 500 },
      }, true);
      if (!b) return c.json({ detail: "validation error" }, 422);
      const kind = b["kind"] as "song" | "instrumental";
      if (!this.cfg.kinds.includes(kind)) return reason(c, 400, "unsupported_kind");
      const eta = this.info().queue_eta_s;
      if (eta > (this.cfg.maxQueueEtaS ?? 1800)) return reason(c, 503, "queue_full", { queue_eta_s: eta });
      if ([...this.requests.values()].filter((r) => r.state === "invoiced").length >= 20) return reason(c, 429, "too_many_open");
      const k = new Uint8Array(randomBytes(32));
      const id = hex(randomBytes(16));
      const paymentHash = "0x" + createHash("sha256").update(k).digest("hex");
      const lyrics = b["lyrics"] ?? "";
      const style = b["style"]!;
      const r: Req = {
        id, idea: b["idea"]!, kind, lyrics, style, state: "invoiced", k, paymentHash, credits: this.allowance,
        iterations: [{ n: 0, kind, lyrics, style, preview: null, blob: null, plain: null, pending: true, failed: false }],
        queuePosition: null, etaS: null, covers: { state: "none", failures: 0, items: [] },
      };
      this.requests.set(id, r);
      const invoice = this.net.addInvoice(paymentHash, BigInt(this.cfg.priceShannons), this.cfg.id);
      return c.json({ id, invoice_address: invoice, payment_hash: paymentHash, amount_shannons: this.cfg.priceShannons });
    });

    app.get(`${p}/requests/:rid`, (c) => {
      const r = this.requests.get(c.req.param("rid"));
      return r ? c.json(this.view(r)) : reason(c, 404, "not_found");
    });

    app.post(`${p}/requests/:rid/iterations`, async (c) => {
      const r = this.requests.get(c.req.param("rid"));
      if (!r) return reason(c, 404, "not_found");
      const b = body(await c.req.json().catch(() => null), {
        action: { type: "string", max: 20, oneOf: ["song", "instrumental", "lyrics"] },
        lyrics: { type: "string", max: 10_000, optional: true }, style: { type: "string", max: 500, optional: true },
        instruction: { type: "string", max: 1000, optional: true },
      });
      if (!b) return c.json({ detail: "validation error" }, 422);
      if (r.state !== "settled") return reason(c, 409, "not_settled", { state: r.state });
      const action = b["action"] as Action;
      if (action !== "lyrics" && !this.cfg.kinds.includes(action)) return reason(c, 400, "unsupported_kind");
      if (r.credits < this.costs[action]) return reason(c, 402, "no_credits");
      const latest = [...r.iterations].reverse().find((i) => !(i.kind === "lyrics" && (i.pending || i.failed || (i.lyrics === "" && i.style === ""))));
      const lyrics = b["lyrics"] ?? latest?.lyrics ?? r.lyrics;
      const style = b["style"] ?? latest?.style ?? r.style;
      r.credits -= this.costs[action];
      const n = Math.max(...r.iterations.map((i) => i.n)) + 1;
      const it: Iter = action === "lyrics"
        ? { n, kind: "lyrics", lyrics: "", style: "", preview: null, blob: null, plain: null, pending: true, failed: false }
        : { n, kind: action, lyrics, style, preview: null, blob: null, plain: null, pending: true, failed: false };
      r.iterations.push(it);
      r.queuePosition = 1;
      r.etaS = 60;
      setTimeout(() => {
        if (action === "lyrics") {
          it.lyrics = `[verse]\nRewritten${b["instruction"] ? ` (${b["instruction"]})` : ""}: ${lyrics.split("\n")[1] ?? ""}`;
          it.style = style;
        } else {
          it.preview = `${r.id}-${n}-preview.ogg`;
          it.plain = `${r.id}-${n}.ogg`;
          this.files.set(it.preview, tone(2, 660));
          this.files.set(it.plain, tone(4, 660));
        }
        it.pending = false;
      }, this.net.iterationMs);
      return c.json({ n, credits_left: r.credits });
    });

    app.post(`${p}/requests/:rid/covers`, (c) => {
      if (this.coverPrice === 0) return reason(c, 400, "covers_off");
      const r = this.requests.get(c.req.param("rid"));
      if (!r) return reason(c, 404, "not_found");
      if (r.state !== "settled") return reason(c, 409, "not_settled");
      const cv = r.covers;
      if (cv.state === "making" || cv.state === "ready") return c.json(this.coversView(r));
      if (cv.state === "unavailable") return reason(c, 409, "covers_unavailable");
      cv.state = "making";
      setTimeout(() => this.finishCovers(r), this.net.coverMs);
      return c.json(this.coversView(r));
    });

    app.post(`${p}/requests/:rid/covers/:i/invoice`, async (c) => {
      const i = c.req.param("i");
      const r = this.requests.get(c.req.param("rid"));
      if (this.coverPrice === 0 || !/^[0-3]$/.test(i) || !r) return reason(c, 404, "not_found");
      const o = r.covers.state === "ready" ? r.covers.items[Number(i)]! : null;
      if (!o || o.state === "settled") return reason(c, 409, "not_ready");
      if (o.state === "ready") {
        const k = new Uint8Array(randomBytes(32));
        this.files.set(`${r.id}-c${i}.muc`, await encryptSong(k, this.coverPlain.get(`${r.id}-${i}`)!));
        o.k = k;
        o.hash = "0x" + createHash("sha256").update(k).digest("hex");
        o.invoice = this.net.addInvoice(o.hash, BigInt(this.coverPrice), this.cfg.id);
        o.state = "invoiced";
      }
      return c.json({ invoice_address: o.invoice, payment_hash: o.hash, amount_shannons: this.coverPrice });
    });

    app.get(`${p}/files/:name`, (c) => {
      const name = c.req.param("name");
      const bytes = FILE_NAME.test(name) || COVER_FILE.test(name) ? this.files.get(name) : undefined;
      if (!bytes) return reason(c, 404, "not_found");
      return c.body(Buffer.from(bytes), 200, {
        "content-type": name.endsWith(".ogg") ? "audio/ogg" : name.endsWith(".jpg") ? "image/jpeg" : "application/octet-stream",
      });
    });
  }
}

/** The fake "Fiber network": the provider's hold invoices and the listener's payments. */
export class FakeNetwork {
  url = "";
  iterationMs = 400;
  /** The payment loop's tick: paid_held -> rendering. */
  tickMs = 300;
  /** Time between rpc.settle and the "settled" transition ("manual": wait for finalize()). */
  settleLagMs: number | "manual" = 800;
  /** Time a cover set takes to render. */
  coverMs = 500;
  /** Time between a cover payment arriving and the provider settling it. */
  coverSettleMs = 300;
  /** Make the next N cover sets fail. */
  coversFail = 0;
  /** Every send_payment the listener's node made, by payment hash. */
  readonly sent: string[] = [];
  readonly providers = new Map<string, FakeProvider>();
  readonly invoices = new Map<string, Invoice>();
  readonly payments = new Map<string, Payment>();
  private server: ServerType | null = null;

  constructor(configs: FakeProviderConfig[]) {
    configs.forEach((cfg, i) => this.providers.set(cfg.id, new FakeProvider(cfg, this, i)));
  }

  addInvoice(hash: string, amount: bigint, provider: string): string {
    const inv = `fakeinvoice:Fibt:${amount}:${hash}`;
    this.invoices.set(inv, { hash, amount, currency: "Fibt", provider });
    return inv;
  }

  provider(id: string): FakeProvider {
    const p = this.providers.get(id);
    if (!p) throw new Error(`no fake provider ${id}`);
    return p;
  }

  /** The site's `GET /api/providers`: `[{...info, url, online}]`. */
  directory() {
    return [...this.providers.values()].map((p) => ({ ...p.info(), url: p.base, online: p.cfg.online ?? true }));
  }

  /** The newest request at that provider. */
  latest(providerId: string): Req {
    const all = [...this.provider(providerId).requests.values()];
    const r = all[all.length - 1];
    if (!r) throw new Error(`no request at ${providerId}`);
    return r;
  }

  /** Finish the render. "manual": stay at "ready" (preview out, key held) until settle(). */
  async complete(providerId: string, settleAfterMs: number | "manual" = 0): Promise<void> {
    const r = this.latest(providerId);
    await this.provider(providerId).complete(r, settleAfterMs);
  }
  async settle(providerId: string): Promise<void> {
    const p = this.provider(providerId);
    const r = this.latest(providerId);
    const fn = p.pendingSettle.get(r.id);
    if (!fn) throw new Error(`nothing to settle for ${r.id}`);
    p.pendingSettle.delete(r.id);
    await fn();
  }
  /** The provider's state catches up with its settle: iterations are accepted from now on. */
  finalize(providerId: string): void {
    const p = this.provider(providerId);
    const r = this.latest(providerId);
    const fn = p.pendingFinalize.get(r.id);
    if (!fn) throw new Error(`nothing to finalize for ${r.id}`);
    p.pendingFinalize.delete(r.id);
    fn();
  }
  fail(providerId: string): void {
    this.provider(providerId).fail(this.latest(providerId));
  }
  /** Credits spent elsewhere (another tab): the next iteration is refused with no_credits. */
  drain(providerId: string): void {
    this.latest(providerId).credits = 0;
  }

  private fiber(app: Hono): void {
    app.post("/fiber/:method", async (c) => {
      const params = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const err = (m: string) => c.json({ error: m });
      switch (c.req.param("method")) {
        case "connect_peer": {
          const p = [...this.providers.values()].find((x) => x.wsAddr === params["address"]);
          return p ? c.json({ result: { pubkey: p.pubkey } }) : err("peer unreachable");
        }
        case "parse_invoice": {
          const inv = this.invoices.get(String(params["invoice"]));
          if (!inv) return err("invalid invoice");
          return c.json({ result: { invoice: { currency: inv.currency, amount: "0x" + inv.amount.toString(16), data: { timestamp: "0x0", payment_hash: inv.hash, attrs: [] } } } });
        }
        case "send_payment": {
          const inv = this.invoices.get(String(params["invoice"]));
          if (!inv) return err("invalid invoice");
          this.sent.push(inv.hash);
          if (!this.payments.has(inv.hash)) {
            this.payments.set(inv.hash, { status: "Inflight" });
            const p = this.provider(inv.provider);
            const r = [...p.requests.values()].find((x) => x.paymentHash === inv.hash);
            if (r) p.received(r);
            for (const cr of p.requests.values()) {
              const i = cr.covers.items.findIndex((o) => o.hash === inv.hash);
              if (i >= 0) p.coverReceived(cr, i);
            }
          }
          return c.json({ result: { payment_hash: inv.hash, status: "Created" } });
        }
        case "get_payment": {
          const hash = String(params["payment_hash"]);
          const pay = this.payments.get(hash);
          if (!pay) return err("Payment session not found");
          return c.json({ result: {
            payment_hash: hash, status: pay.status,
            ...(pay.preimage ? { payment_preimage: pay.preimage } : {}),
            ...(pay.error ? { failed_error: pay.error } : {}),
          } });
        }
        default:
          return err("method not supported by the fake network");
      }
    });
  }

  async start(): Promise<string> {
    const app = new Hono();
    // Like the real provider's CORSMiddleware (GET/POST, content-type), plus Fiber's header.
    app.use("*", cors({ origin: (o) => o, allowMethods: ["GET", "POST"], allowHeaders: ["content-type"] }));
    for (const p of this.providers.values()) p.routes(app);
    this.fiber(app);
    await new Promise<void>((resolve) => {
      this.server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => {
        this.url = `http://127.0.0.1:${info.port}`;
        resolve();
      });
    });
    return this.url;
  }

  async stop(): Promise<void> {
    const s = this.server;
    if (!s) return;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    this.server = null;
  }
}

export const DEMO_PROVIDERS: FakeProviderConfig[] = [
  { id: "alpha", name: "Night Owl Studio", priceShannons: 20 * 1e8, kinds: ["song", "instrumental"], queueEtaS: 240, coverPriceShannons: 2 * 1e8 },
  { id: "beta", name: "Loop Garage", priceShannons: 12 * 1e8, kinds: ["instrumental"], queueEtaS: 60 },
  { id: "gamma", name: "Basement Rig", priceShannons: 15 * 1e8, kinds: ["song"], online: false },
];
