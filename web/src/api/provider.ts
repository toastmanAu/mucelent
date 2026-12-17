// Client for the provider HTTP API (provider/mucelent_provider/service.py).
// Every response is untrusted: bodies are validated at runtime and any mismatch throws
// ProviderProtocolError. URLs the provider returns must be http(s).

export type Kind = "song" | "instrumental";
export type Action = "song" | "instrumental" | "lyrics";

const REQUEST_TIMEOUT_MS = 15_000;
// A draft is a real LLM call (17-42 s measured live). The provider gives up after 90 s, answers
// 504 draft_timeout and does not count that draft; Cloudflare's edge would answer 524 at ~100 s.
// Wait past the provider's deadline so its own answer reaches us.
const DRAFT_TIMEOUT_MS = 110_000;
const BYTES_TIMEOUT_MS = 120_000;
const SESSION_KEY = "mucelent.session";

// ---- errors ------------------------------------------------------------------------

export class ProviderError extends Error {
  constructor(message: string, readonly status: number, readonly reason: string | null) {
    super(message);
    this.name = new.target.name;
  }
}
export class ProviderProtocolError extends ProviderError {
  constructor(message: string) { super(message, 0, "protocol"); }
}
export class ProviderHttpError extends ProviderError {
  constructor(status: number, reason: string | null = null) {
    super(`provider returned HTTP ${status}${reason ? ` (${reason})` : ""}`, status, reason);
  }
}
export class QueueFullError extends ProviderHttpError {
  constructor(readonly queueEtaS: number) { super(503, "queue_full"); }
}
export class TooManyOpenError extends ProviderHttpError { constructor() { super(429, "too_many_open"); } }
/** This client (address) already holds the provider's per-client maximum of unpaid invoices. */
export class OpenLimitError extends ProviderHttpError { constructor() { super(429, "open_limit"); } }
/** Drafts are paused while paid work is queued; the draft was not counted. */
export class ProviderBusyError extends ProviderHttpError { constructor() { super(503, "busy"); } }
export class FiberUnavailableError extends ProviderHttpError { constructor() { super(502, "fiber_unavailable"); } }
export class NoCreditsError extends ProviderHttpError { constructor() { super(402, "no_credits"); } }
export class NotSettledError extends ProviderHttpError { constructor() { super(409, "not_settled"); } }
export class DraftLimitError extends ProviderHttpError { constructor() { super(429, "draft_limit"); } }
export class DraftFailedError extends ProviderHttpError { constructor() { super(502, "draft_failed"); } }
export class DraftTimeoutError extends ProviderHttpError { constructor() { super(504, "draft_timeout"); } }
export class BrokerUnavailableError extends ProviderHttpError {
  constructor(status = 502) { super(status, "broker_unavailable"); }
}
export class UnsupportedKindError extends ProviderHttpError { constructor() { super(400, "unsupported_kind"); } }
/** Style + lyrics exceed what this provider's song engine takes in one prompt (ACE Music: 4096). */
export class TextTooLongError extends ProviderHttpError {
  constructor(readonly maxChars: number) { super(400, "text_too_long"); }
}
export class NotFoundError extends ProviderHttpError { constructor() { super(404, "not_found"); } }
/** A cover invoice was asked for an option that cannot take one now (no ready set, or already settled). */
export class NotReadyError extends ProviderHttpError { constructor() { super(409, "not_ready"); } }
/** The cover set failed twice: this song gets no cover art. */
export class CoversUnavailableError extends ProviderHttpError { constructor() { super(409, "covers_unavailable"); } }
/** This client started too many cover sets in the last hour. */
export class CoverLimitError extends ProviderHttpError { constructor() { super(429, "cover_limit"); } }

// ---- types (camelCase mirror of the provider's JSON) --------------------------------

export interface ProviderInfo {
  id: string;
  name: string;
  priceShannons: number;
  allowance: number;
  costs: Record<string, number>;
  kinds: string[];
  fnnPubkey: string | null;
  fnnWsAddr: string | null;
  /** Plain TCP multiaddr for a listener's own fnn (it cannot dial wss); absent from older providers. */
  fnnP2pAddr?: string | null;
  queueEtaS: number | null;
  /** Price of one full-size cover; 0n when the provider offers no covers (or predates them). */
  coverPriceShannons: bigint;
  /** The provider's song model: "yue2" or "ace" (ACE Music); "yue2" for a provider predating it. */
  songEngine: string;
}
export interface Draft { lyrics: string; style: string }
/** `seconds`: the length of an instrumental; a song takes none. */
export interface CreateRequestInput { idea: string; kind: Kind; lyrics: string; style: string; seconds?: number }
export interface CreatedRequest {
  id: string;
  invoiceAddress: string;
  paymentHash: string;
  amountShannons: number;
}
export interface Iteration {
  n: number;
  kind: string;
  lyrics: string;
  style: string;
  previewUrl: string | null;
  blobUrl: string | null;
  audioUrl: string | null;
  pending: boolean;
  failed: boolean;
}
export interface RequestView {
  state: string;
  creditsLeft: number;
  queuePosition: number | null;
  etaS: number | null;
  iterations: Iteration[];
  /** The song's cover art; null when the provider offers none (or predates covers). */
  covers: CoverSet | null;
}
export type CoverSetState = "none" | "making" | "ready" | "failed" | "unavailable";
export type CoverItemState = "ready" | "invoiced" | "settled";
export interface CoverItem {
  index: number;
  state: CoverItemState;
  previewUrl: string;
  /** Lowercase 0x-hex; set only while invoiced or settled. */
  paymentHash: string | null;
  blobUrl: string | null;
}
export interface CoverSet { state: CoverSetState; priceShannons: bigint; items: CoverItem[] }
export interface CoverInvoice { invoice: string; paymentHash: string; amountShannons: bigint }
export interface IterateOptions { lyrics?: string; style?: string; instruction?: string }
export interface IterateResult { n: number; creditsLeft: number }

// ---- validators --------------------------------------------------------------------

type Obj = Record<string, unknown>;

function obj(v: unknown, what: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new ProviderProtocolError(`${what}: expected an object`);
  }
  return v as Obj;
}
function str(o: Obj, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new ProviderProtocolError(`field ${k}: expected string`);
  return v;
}
function num(o: Obj, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ProviderProtocolError(`field ${k}: expected number`);
  return v;
}
function bool(o: Obj, k: string): boolean {
  const v = o[k];
  if (typeof v !== "boolean") throw new ProviderProtocolError(`field ${k}: expected boolean`);
  return v;
}
function nullable<T>(o: Obj, k: string, f: (o: Obj, k: string) => T): T | null {
  return o[k] === null || o[k] === undefined ? null : f(o, k);
}
function oneOf<T extends string>(o: Obj, k: string, allowed: readonly T[]): T {
  const v = str(o, k);
  if (!(allowed as readonly string[]).includes(v)) throw new ProviderProtocolError(`field ${k}: unknown value`);
  return v as T;
}
/** A non-negative safe integer amount, as a bigint. */
function shannons(o: Obj, k: string): bigint {
  const v = num(o, k);
  if (!Number.isSafeInteger(v) || v < 0) throw new ProviderProtocolError(`field ${k}: expected a non-negative integer`);
  return BigInt(v);
}
/** A 32-byte payment hash, 0x-prefixed, returned lowercase. */
function hash(o: Obj, k: string): string {
  const v = str(o, k);
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new ProviderProtocolError(`field ${k}: expected a 32-byte hex hash`);
  return v.toLowerCase();
}
function strList(o: Obj, k: string): string[] {
  const v = o[k];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ProviderProtocolError(`field ${k}: expected string array`);
  }
  return v as string[];
}
function numMap(o: Obj, k: string): Record<string, number> {
  const m = obj(o[k], k);
  const out: Record<string, number> = {};
  for (const key of Object.keys(m)) out[key] = num(m, key);
  return out;
}

/** Resolve against the provider base; only http(s) results are accepted. */
export function resolveUrl(base: string, raw: string): string {
  let u: URL;
  try {
    u = new URL(raw, base.endsWith("/") ? base : `${base}/`);
  } catch {
    throw new ProviderProtocolError("invalid URL from provider");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ProviderProtocolError(`refusing ${u.protocol} URL from provider`);
  }
  return u.href;
}

/** Relative paths ("/files/x") resolve against base's origin-path join, not its root. */
function url(base: string, o: Obj, k: string): string | null {
  const raw = nullable(o, k, str);
  if (raw === null) return null;
  // Resolve root-relative paths against the configured base (a provider may live under a prefix).
  const b = base.replace(/\/+$/, "");
  return resolveUrl(b, raw.startsWith("/") && !raw.startsWith("//") ? `${b}${raw}` : raw);
}

/** Validates a provider's `/info` body (also the entries of the site's `GET /api/providers`). */
export function parseInfo(v: unknown): ProviderInfo {
  const o = obj(v, "info");
  return {
    id: str(o, "id"), name: str(o, "name"), priceShannons: num(o, "price_shannons"),
    allowance: num(o, "allowance"), costs: numMap(o, "costs"), kinds: strList(o, "kinds"),
    fnnPubkey: nullable(o, "fnn_pubkey", str), fnnWsAddr: nullable(o, "fnn_ws_addr", str),
    fnnP2pAddr: nullable(o, "fnn_p2p_addr", str), queueEtaS: nullable(o, "queue_eta_s", num),
    coverPriceShannons: nullable(o, "cover_price_shannons", shannons) ?? 0n,
    songEngine: nullable(o, "song_engine", str) ?? "yue2",
  };
}

const COVER_SET_STATES = ["none", "making", "ready", "failed", "unavailable"] as const;
const COVER_ITEM_STATES = ["ready", "invoiced", "settled"] as const;

function parseCoverItem(base: string, v: unknown): CoverItem {
  const o = obj(v, "cover");
  const index = num(o, "index");
  if (!Number.isInteger(index) || index < 0 || index > 3) throw new ProviderProtocolError("field index: expected 0-3");
  const state = oneOf(o, "state", COVER_ITEM_STATES);
  const previewUrl = url(base, o, "preview_url");
  if (previewUrl === null) throw new ProviderProtocolError("field preview_url: expected string");
  const paymentHash = nullable(o, "payment_hash", hash);
  const blobUrl = url(base, o, "blob_url");
  if (state !== "ready" && (paymentHash === null || blobUrl === null)) {
    throw new ProviderProtocolError(`a ${state} cover must carry payment_hash and blob_url`);
  }
  return { index, state, previewUrl, paymentHash, blobUrl };
}

function parseCoverSet(base: string, v: unknown): CoverSet {
  const o = obj(v, "covers");
  const items = o["items"];
  if (!Array.isArray(items)) throw new ProviderProtocolError("field items: expected array");
  return {
    state: oneOf(o, "state", COVER_SET_STATES), priceShannons: shannons(o, "price_shannons"),
    items: items.map((i) => parseCoverItem(base, i)),
  };
}

function parseIteration(base: string, v: unknown): Iteration {
  const o = obj(v, "iteration");
  return {
    n: num(o, "n"), kind: str(o, "kind"), lyrics: str(o, "lyrics"), style: str(o, "style"),
    previewUrl: url(base, o, "preview_url"), blobUrl: url(base, o, "blob_url"),
    audioUrl: url(base, o, "audio_url"), pending: bool(o, "pending"), failed: bool(o, "failed"),
  };
}

function parseRequestView(base: string, v: unknown): RequestView {
  const o = obj(v, "request");
  const its = o["iterations"];
  if (!Array.isArray(its)) throw new ProviderProtocolError("field iterations: expected array");
  return {
    state: str(o, "state"), creditsLeft: num(o, "credits_left"),
    queuePosition: nullable(o, "queue_position", num), etaS: nullable(o, "eta_s", num),
    iterations: its.map((i) => parseIteration(base, i)),
    covers: coversOrNull(base, o["covers"]),
  };
}

/**
 * Covers inside the song's view. A malformed covers object hides the card (null) instead of
 * failing the whole view: the paid song must keep working. startCovers stays strict.
 */
function coversOrNull(base: string, v: unknown): CoverSet | null {
  if (v === null || v === undefined) return null;
  try {
    return parseCoverSet(base, v);
  } catch (e) {
    if (e instanceof ProviderProtocolError) return null;
    throw e;
  }
}

// ---- session id --------------------------------------------------------------------

/**
 * One random id per browser session. Still sent with drafts for compatibility, but it grants
 * nothing: providers limit drafts per client address.
 */
export function getSessionId(): string {
  const existing = sessionStorage.getItem(SESSION_KEY);
  if (existing) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  sessionStorage.setItem(SESSION_KEY, id);
  return id;
}

// ---- client ------------------------------------------------------------------------

export class ProviderClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async info(signal?: AbortSignal): Promise<ProviderInfo> {
    return parseInfo(await this.json("GET", "/info", undefined, signal));
  }

  /** `style`: a chosen style preset's tags; the provider then asks the model for the words only. */
  async draft(idea: string, kind: Kind, session: string, signal?: AbortSignal, style?: string, seconds?: number): Promise<Draft> {
    const body: Obj = { idea, kind, session };
    if (style) body.style = style;
    if (kind === "instrumental" && seconds !== undefined) body.seconds = seconds; // the arrangement is written to fit
    const o = obj(await this.json("POST", "/drafts", body, signal, DRAFT_TIMEOUT_MS), "draft");
    return { lyrics: str(o, "lyrics"), style: str(o, "style") };
  }

  async createRequest(input: CreateRequestInput, signal?: AbortSignal): Promise<CreatedRequest> {
    const o = obj(await this.json("POST", "/requests", input, signal), "created request");
    return {
      id: str(o, "id"), invoiceAddress: str(o, "invoice_address"),
      paymentHash: str(o, "payment_hash"), amountShannons: num(o, "amount_shannons"),
    };
  }

  async getRequest(id: string, signal?: AbortSignal): Promise<RequestView> {
    return parseRequestView(this.baseUrl, await this.json("GET", `/requests/${encodeURIComponent(id)}`, undefined, signal));
  }

  async iterate(id: string, action: Action, opts: IterateOptions = {}, signal?: AbortSignal): Promise<IterateResult> {
    const body: Obj = { action };
    for (const k of ["lyrics", "style", "instruction"] as const) {
      if (opts[k] !== undefined) body[k] = opts[k];
    }
    const o = obj(await this.json("POST", `/requests/${encodeURIComponent(id)}/iterations`, body, signal), "iteration result");
    return { n: num(o, "n"), creditsLeft: num(o, "credits_left") };
  }

  /** Starts the song's cover set (or returns the one already making/ready). Free. */
  async startCovers(id: string, signal?: AbortSignal): Promise<CoverSet> {
    return parseCoverSet(this.baseUrl, await this.json("POST", `/requests/${encodeURIComponent(id)}/covers`, undefined, signal));
  }

  /** The hold invoice for one cover option; asking again while it is open returns the same one. */
  async coverInvoice(id: string, index: number, signal?: AbortSignal): Promise<CoverInvoice> {
    const path = `/requests/${encodeURIComponent(id)}/covers/${encodeURIComponent(String(index))}/invoice`;
    const o = obj(await this.json("POST", path, undefined, signal), "cover invoice");
    return { invoice: str(o, "invoice_address"), paymentHash: hash(o, "payment_hash"), amountShannons: shannons(o, "amount_shannons") };
  }

  /** Fetch a file the provider served (blob, preview, audio). `url` may be relative. */
  async fetchBytes(url: string, signal?: AbortSignal): Promise<Uint8Array> {
    const target = resolveUrl(this.baseUrl, url.startsWith("/") && !url.startsWith("//") ? `${this.baseUrl}${url}` : url);
    return this.request(target, { method: "GET" }, BYTES_TIMEOUT_MS, signal, async (res) => {
      if (!res.ok) throw new ProviderHttpError(res.status);
      return new Uint8Array(await res.arrayBuffer());
    });
  }

  /** Runs fetch + body read under one timeout (and the caller's signal, if any). */
  private async request<T>(
    target: string, init: RequestInit, ms: number, signal: AbortSignal | undefined,
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    const timer = new AbortController();
    const handle = setTimeout(
      () => timer.abort(Object.assign(new Error(`provider request timed out after ${ms} ms`), { name: "TimeoutError" })), ms);
    const sig = signal ? AbortSignal.any([timer.signal, signal]) : timer.signal;
    // The same signal cuts off the body read too, even if the body stream ignores it.
    const aborted = new Promise<never>((_, reject) => {
      const fire = () => reject(sig.reason);
      if (sig.aborted) fire(); else sig.addEventListener("abort", fire, { once: true });
    });
    aborted.catch(() => {});
    try {
      return await Promise.race([
        (async () => read(await fetch(target, { ...init, signal: sig })))(),
        aborted,
      ]);
    } finally {
      clearTimeout(handle);
    }
  }

  private async json(
    method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal, ms = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    return this.request(`${this.baseUrl}${path}`, init, ms, signal, async (res) => {
      let parsed: unknown;
      let parseFailed = false;
      try {
        parsed = await res.json();
      } catch {
        parseFailed = true;
      }
      if (!res.ok) throw this.httpError(res.status, parseFailed ? null : parsed);
      if (parseFailed) throw new ProviderProtocolError("response is not valid JSON");
      return parsed;
    });
  }

  private httpError(status: number, body: unknown): ProviderHttpError {
    const o = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Obj) : {};
    const reason = typeof o["reason"] === "string" ? o["reason"] : null;
    switch (`${status} ${reason}`) {
      case "503 queue_full": {
        const eta = o["queue_eta_s"];
        return new QueueFullError(typeof eta === "number" && Number.isFinite(eta) ? eta : 0);
      }
      case "429 too_many_open": return new TooManyOpenError();
      case "429 open_limit": return new OpenLimitError();
      case "503 busy": return new ProviderBusyError();
      case "429 draft_limit": return new DraftLimitError();
      case "502 fiber_unavailable": return new FiberUnavailableError();
      case "502 draft_failed": return new DraftFailedError();
      case "504 draft_timeout": return new DraftTimeoutError();
      case "502 broker_unavailable":
      case "503 broker_unavailable": return new BrokerUnavailableError(status);
      case "402 no_credits": return new NoCreditsError();
      case "409 not_settled": return new NotSettledError();
      case "409 not_ready": return new NotReadyError();
      case "409 covers_unavailable": return new CoversUnavailableError();
      case "429 cover_limit": return new CoverLimitError();
      case "400 unsupported_kind": return new UnsupportedKindError();
      case "400 text_too_long": {
        const max = o["max_chars"];
        return new TextTooLongError(typeof max === "number" && Number.isFinite(max) ? max : 0);
      }
      case "404 not_found": return new NotFoundError();
      default: return new ProviderHttpError(status, reason);
    }
  }
}
