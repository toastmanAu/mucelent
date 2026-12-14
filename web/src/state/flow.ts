// Pure logic of the listener flow: which screen, which provider, what a request's status means.
// No I/O here, so every rule that touches money or resume is unit-tested on its own.

import { parseInfo, type Iteration, type Kind, type ProviderInfo, type RequestView } from "../api/provider";
import type { InvoiceInfo, PreimageResult } from "../fiber/ListenerNode";
import { INVOICE_CURRENCY } from "../fiber/ListenerNode";
import type { PaidVia, StoredRequest } from "./requests";

// ---- provider directory ------------------------------------------------------------------

/** One entry of the site's `GET /api/providers`, validated. */
export interface ProviderEntry { info: ProviderInfo; url: string; online: boolean }

/** Validates the directory; malformed entries are skipped, never shown. */
export function parseDirectory(list: unknown): ProviderEntry[] {
  if (!Array.isArray(list)) return [];
  const out: ProviderEntry[] = [];
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    const o = raw as { url?: unknown; online?: unknown };
    if (typeof o.url !== "string" || !/^https?:\/\//.test(o.url)) continue;
    try {
      out.push({ info: parseInfo(raw), url: o.url, online: o.online === true });
    } catch { /* malformed: skip */ }
  }
  return out;
}

/** Drafts go to the first online provider that supports the kind (ruling 5). */
/** Providers that answered draft_limit for this session are skipped. */
export function draftProvider(entries: ProviderEntry[], kind: Kind, limited: ReadonlySet<string> = new Set()): ProviderEntry | null {
  return entries.find((e) => e.online && e.info.kinds.includes(kind) && !limited.has(e.url)) ?? null;
}

export type Unavailable = "offline" | "queue_full" | "kind" | "no_fiber" | null;

/** Why a provider card is disabled for this kind, or null if it can be chosen. */
export function unavailable(e: ProviderEntry, kind: Kind, queueFull: ReadonlySet<string>): Unavailable {
  if (!e.online) return "offline";
  if (!e.info.kinds.includes(kind)) return "kind";
  if (queueFull.has(e.url)) return "queue_full";
  if (e.info.fnnPubkey === null || e.info.fnnWsAddr === null) return "no_fiber";
  return null;
}

// ---- screens -----------------------------------------------------------------------------

/** A paid (or about to be paid) request the app watches. K is never part of it. */
export interface Job {
  providerUrl: string;
  requestId: string;
  paymentHash: string;
  /** Only the node that paid can learn K: the in-browser node, or the listener's own fnn. */
  paidVia: PaidVia;
  /** That fnn's RPC URL (never its token); null for the browser node. */
  byoUrl: string | null;
  /** A short name for the song, when one was stored with it. */
  title?: string;
}

const MAX_SONG_TITLE = 60;
/** A short name for a song: the idea's first line, on one line. */
export function songTitle(idea: string): string {
  const line = (idea.trim().split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(line); // whole characters: a cut never splits an emoji
  return chars.length <= MAX_SONG_TITLE ? line : `${chars.slice(0, MAX_SONG_TITLE - 1).join("").trimEnd()}…`;
}

export type Screen =
  | { kind: "idea" }
  | { kind: "draft" }
  | { kind: "providers" }
  | { kind: "wallet" }
  | { kind: "pay" }
  | { kind: "job"; job: Job }
  | { kind: "resume"; jobs: Job[] };

/**
 * Where the app starts: a fresh idea, the one song still in progress, or else the "Your songs"
 * list (several rows, or any already-unlocked song: those never auto-open).
 */
export function startScreen(open: StoredRequest[]): Screen {
  const jobs = open.map((r): Job => ({
    providerUrl: r.providerUrl, requestId: r.requestId, paymentHash: r.paymentHash,
    paidVia: r.paidVia === "byo" ? "byo" : "browser", byoUrl: r.paidVia === "byo" ? r.byoUrl ?? null : null,
    ...(typeof r.title === "string" && r.title !== "" ? { title: r.title } : {}),
  }));
  if (jobs.length === 0) return { kind: "idea" };
  if (jobs.length === 1 && open[0]!.unlocked !== true) return { kind: "job", job: jobs[0]! };
  return { kind: "resume", jobs };
}

// ---- pay ---------------------------------------------------------------------------------

export type InvoiceCheck = { ok: true; amount: bigint } | { ok: false; message: string };

/**
 * The amount shown is the one the listener's own node decoded. Refuse unless it equals both the
 * amount the provider returned with the invoice and the price it advertised, in Fibt.
 */
export function checkInvoice(inv: InvoiceInfo, createdAmount: number, advertised: number, expectedHash: string): InvoiceCheck {
  if (inv.currency !== INVOICE_CURRENCY) return { ok: false, message: "The invoice is not for Fiber on CKB testnet. Not paying." };
  if (inv.paymentHash !== expectedHash.toLowerCase()) return { ok: false, message: "The invoice doesn't match this request. Not paying." };
  const asBig = (n: number) => (Number.isSafeInteger(n) && n >= 0 ? BigInt(n) : -1n);
  if (inv.amountShannons <= 0n || inv.amountShannons !== asBig(createdAmount) || inv.amountShannons !== asBig(advertised)) {
    return { ok: false, message: "The invoice asks for a different amount than this provider advertises. Not paying." };
  }
  return { ok: true, amount: inv.amountShannons };
}

// ---- job ---------------------------------------------------------------------------------

export type KeyState = { status: "waiting" } | PreimageResult;

export type Phase =
  | "awaiting_payment" // invoice not yet seen as paid by the provider
  | "rendering"
  | "preview"          // preview ready, key not yet released
  | "unlocked"
  | "refunded"         // our node says the payment failed: the held payment came back
  | "bad_key"          // our node claims Success with a missing/wrong preimage: NOT a refund
  | "cancelled";       // the provider says cancelled/expired; our node hasn't confirmed the refund yet

/**
 * The job's phase. Money facts come from the listener's own node (the key, the refund); the
 * provider's view only says how far the render got.
 */
export function jobPhase(view: RequestView | null, key: KeyState): Phase {
  if (key.status === "Success") return "unlocked";
  if (key.status === "Failed") return key.badPreimage ? "bad_key" : "refunded";
  if (view === null) return "rendering";
  if (view.state === "cancelled" || view.state === "expired") return "cancelled";
  if (firstIteration(view)?.previewUrl) return "preview";
  if (view.state === "invoiced") return "awaiting_payment";
  return "rendering";
}

export function firstIteration(view: RequestView): Iteration | undefined {
  return view.iterations.find((i) => i.n === 0);
}

/** Later versions (n > 0), newest first. */
export function laterIterations(view: RequestView): Iteration[] {
  return view.iterations.filter((i) => i.n > 0).sort((a, b) => b.n - a.n);
}

export type IterAction = "song" | "instrumental" | "lyrics";

/** An action can be clicked only if the provider prices it and it costs no more than what is left. */
export function affordable(costs: Record<string, number>, creditsLeft: number, action: IterAction, exhausted: boolean): boolean {
  const cost = costs[action];
  return !exhausted && typeof cost === "number" && cost <= creditsLeft;
}

export function formatEta(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return "under a minute";
  const min = Math.round(seconds / 60);
  return `about ${min} min`;
}

/** Lengths offered for an instrumental, in seconds (the provider accepts 30 to 300). */
export const INSTRUMENTAL_LENGTHS = [30, 60, 120, 180, 300] as const;
export const DEFAULT_INSTRUMENTAL_SECONDS = 60;

export function lengthLabel(seconds: number): string {
  if (seconds % 60 !== 0) return `${seconds} seconds`;
  return seconds === 60 ? "1 minute" : `${seconds / 60} minutes`;
}
