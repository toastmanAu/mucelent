// Client for the provider HTTP API (provider/mucelent_provider/service.py).
// Every response is untrusted: bodies are validated at runtime and any mismatch throws
// ProviderProtocolError. URLs the provider returns must be http(s).

export type Kind = "song" | "instrumental";
export type Action = "song" | "instrumental" | "lyrics";

const REQUEST_TIMEOUT_MS = 15_000;
const BYTES_TIMEOUT_MS = 120_000;
const SESSION_KEY = "mucelent.session";

// ---- errors ------------------------------------------------------------------------

export class ProviderProtocolError extends Error {
  constructor(message: string) { super(message); this.name = "ProviderProtocolError"; }
}
export class ProviderHttpError extends Error {
  constructor(readonly status: number, readonly reason: string | null = null) {
    super(`provider returned HTTP ${status}${reason ? ` (${reason})` : ""}`);
    this.name = "ProviderHttpError";
  }
}
export class QueueFullError extends ProviderHttpError {
  constructor(readonly queueEtaS: number) { super(503, "queue_full"); this.name = "QueueFullError"; }
}
export class TooManyOpenError extends ProviderHttpError {
  constructor() { super(429, "too_many_open"); this.name = "TooManyOpenError"; }
}
export class FiberUnavailableError extends ProviderHttpError {
  constructor() { super(502, "fiber_unavailable"); this.name = "FiberUnavailableError"; }
}
export class NoCreditsError extends ProviderHttpError {
  constructor() { super(402, "no_credits"); this.name = "NoCreditsError"; }
}
export class NotSettledError extends ProviderHttpError {
  constructor() { super(409, "not_settled"); this.name = "NotSettledError"; }
}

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
  queueEtaS: number | null;
}
export interface Draft { lyrics: string; style: string }
export interface CreateRequestInput { idea: string; kind: Kind; lyrics: string; style: string }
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
}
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

function parseInfo(v: unknown): ProviderInfo {
  const o = obj(v, "info");
  return {
    id: str(o, "id"), name: str(o, "name"), priceShannons: num(o, "price_shannons"),
    allowance: num(o, "allowance"), costs: numMap(o, "costs"), kinds: strList(o, "kinds"),
    fnnPubkey: nullable(o, "fnn_pubkey", str), fnnWsAddr: nullable(o, "fnn_ws_addr", str),
    queueEtaS: nullable(o, "queue_eta_s", num),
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
  };
}

// ---- session id --------------------------------------------------------------------

/** One random id per browser session; the provider uses it to rate-limit drafts. */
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

  async info(): Promise<ProviderInfo> {
    return parseInfo(await this.json("GET", "/info"));
  }

  async draft(idea: string, kind: Kind, session: string): Promise<Draft> {
    const o = obj(await this.json("POST", "/drafts", { idea, kind, session }), "draft");
    return { lyrics: str(o, "lyrics"), style: str(o, "style") };
  }

  async createRequest(input: CreateRequestInput): Promise<CreatedRequest> {
    const o = obj(await this.json("POST", "/requests", input), "created request");
    return {
      id: str(o, "id"), invoiceAddress: str(o, "invoice_address"),
      paymentHash: str(o, "payment_hash"), amountShannons: num(o, "amount_shannons"),
    };
  }

  async getRequest(id: string): Promise<RequestView> {
    return parseRequestView(this.baseUrl, await this.json("GET", `/requests/${encodeURIComponent(id)}`));
  }

  async iterate(id: string, action: Action, opts: IterateOptions = {}): Promise<IterateResult> {
    const body: Obj = { action };
    for (const k of ["lyrics", "style", "instruction"] as const) {
      if (opts[k] !== undefined) body[k] = opts[k];
    }
    const o = obj(await this.json("POST", `/requests/${encodeURIComponent(id)}/iterations`, body), "iteration result");
    return { n: num(o, "n"), creditsLeft: num(o, "credits_left") };
  }

  /** Fetch a file the provider served (blob, preview, audio). `url` may be relative. */
  async fetchBytes(url: string): Promise<Uint8Array> {
    const target = resolveUrl(this.baseUrl, url.startsWith("/") && !url.startsWith("//") ? `${this.baseUrl}${url}` : url);
    const res = await this.fetchWithTimeout(target, { method: "GET" }, BYTES_TIMEOUT_MS);
    if (!res.ok) throw new ProviderHttpError(res.status);
    return new Uint8Array(await res.arrayBuffer());
  }

  private async fetchWithTimeout(target: string, init: RequestInit, ms: number): Promise<Response> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`provider request timed out after ${ms} ms`)), ms);
    try {
      return await fetch(target, { ...init, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async json(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await this.fetchWithTimeout(`${this.baseUrl}${path}`, init, REQUEST_TIMEOUT_MS);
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
  }

  private httpError(status: number, body: unknown): ProviderHttpError {
    const o = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Obj) : {};
    const reason = typeof o["reason"] === "string" ? o["reason"] : null;
    if (status === 503 && reason === "queue_full") {
      const eta = o["queue_eta_s"];
      return new QueueFullError(typeof eta === "number" && Number.isFinite(eta) ? eta : 0);
    }
    if (status === 429 && reason === "too_many_open") return new TooManyOpenError();
    if (status === 502 && reason === "fiber_unavailable") return new FiberUnavailableError();
    if (status === 402 && reason === "no_credits") return new NoCreditsError();
    if (status === 409 && reason === "not_settled") return new NotSettledError();
    return new ProviderHttpError(status, reason);
  }
}
