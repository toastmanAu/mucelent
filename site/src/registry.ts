import { ccc } from "@ckb-ccc/core";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { ProviderDirectory, type FetchLike, type ProviderEntry, type ProviderSource } from "./providers.js";
import { normalizeNodePubkey } from "./topup.js";

/** ASCII "MUCPROV1": the first 8 bytes of every registry cell's output data. */
export const REGISTRY_PREFIX = "MUCPROV1";
export const REGISTRY_PREFIX_HEX = "0x4d554350524f5631";
/** Whole output data (prefix + JSON), in bytes. Encoding refuses more; parsing skips more. */
export const MAX_REGISTRY_DATA_BYTES = 512;
export const MAX_REGISTRY_PAGES = 10;
export const REGISTRY_PAGE_SIZE = 100;
/** At most this many registry entries get their `/info` polled. */
export const MAX_REGISTRY_ENTRIES = 20;
export const REGISTRY_CACHE_MS = 60_000;
/** Overall deadline for one registry read (indexer pages + DNS pre-checks). */
export const REGISTRY_DEADLINE_MS = 8_000;

/** At most this many registrant locks are searched (one exact get_cells search each). */
export const MAX_REGISTRY_LOCKS = 20;
const MAX_LOCK_ARGS_BYTES = 256;

/** A lock script in the indexer's raw JSON shape. */
export interface RegistryLock {
  code_hash: string;
  hash_type: string;
  args: string;
}

/**
 * Parses REGISTRY_LOCKS: comma-separated `codeHash:hashType:args` lock scripts. Lowercased and
 * deduplicated; throws on anything malformed or on more than 20 locks.
 */
export function parseRegistryLocks(value: string): RegistryLock[] {
  const out: RegistryLock[] = [];
  const seen = new Set<string>();
  for (const part of value.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(0x[0-9a-f]{64}):(type|data|data1|data2):(0x(?:[0-9a-f]{2})*)$/.exec(part.toLowerCase());
    if (!m || (m[3]!.length - 2) / 2 > MAX_LOCK_ARGS_BYTES) {
      throw new Error(`REGISTRY_LOCKS: not a codeHash:hashType:args lock script: ${part}`);
    }
    const lock = { code_hash: m[1]!, hash_type: m[2]!, args: m[3]! };
    const key = `${lock.code_hash}:${lock.hash_type}:${lock.args}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(lock);
  }
  if (out.length > MAX_REGISTRY_LOCKS) throw new Error(`REGISTRY_LOCKS: at most ${MAX_REGISTRY_LOCKS} locks`);
  return out;
}

export interface RegistryRecord {
  id: string;
  url: string;
  fnn_pubkey: string;
}

export interface RegistryEntry extends RegistryRecord {
  /** Hash of the lock that owns the cell: who registered it. */
  lock_hash: string;
  block_number: number;
  out_point: { tx_hash: string; index: string };
}

/** The subset of CCC's JSON-RPC requestor that the registry needs (raw snake_case JSON). */
export interface RawRpc {
  request(method: string, params: unknown[]): Promise<unknown>;
}

const ID_RE = /^[a-z0-9-]{1,64}$/;
const RECORD_KEYS = ["id", "url", "fnn_pubkey"] as const;

function normalizeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  return value.replace(/\/+$/, "");
}

/** Validates and normalizes a record, or returns null. Shared by the encoder and the parser. */
export function validateRecord(value: unknown): RegistryRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== RECORD_KEYS.length || !RECORD_KEYS.every((k) => keys.includes(k))) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !ID_RE.test(v.id)) return null;
  const url = normalizeUrl(v.url);
  const fnn_pubkey = normalizeNodePubkey(v.fnn_pubkey);
  if (!url || !fnn_pubkey) return null;
  return { id: v.id, url, fnn_pubkey };
}

/** `utf8("MUCPROV1") ‖ utf8(JSON{id, url, fnn_pubkey})`, keys in that order. Throws if invalid or > 512 B. */
export function encodeRegistryData(record: RegistryRecord): ccc.Hex {
  const r = validateRecord(record);
  if (!r) throw new Error("invalid registry record (id, url or fnn_pubkey)");
  const text = REGISTRY_PREFIX + JSON.stringify({ id: r.id, url: r.url, fnn_pubkey: r.fnn_pubkey });
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_REGISTRY_DATA_BYTES) {
    throw new Error(`registry data is ${bytes.length} bytes, over the ${MAX_REGISTRY_DATA_BYTES}-byte cap`);
  }
  return ccc.hexFrom(bytes);
}

/** Parses registry output data, or returns null for anything malformed. */
export function decodeRegistryData(dataHex: unknown): RegistryRecord | null {
  if (typeof dataHex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(dataHex)) return null;
  if ((dataHex.length - 2) / 2 > MAX_REGISTRY_DATA_BYTES) return null;
  if (!dataHex.toLowerCase().startsWith(REGISTRY_PREFIX_HEX)) return null;
  let parsed: unknown;
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(ccc.bytesFrom(dataHex).subarray(REGISTRY_PREFIX.length));
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  return validateRecord(parsed);
}

function rawLockHash(lock: unknown): string | null {
  if (lock === null || typeof lock !== "object") return null;
  const l = lock as Record<string, unknown>;
  try {
    return ccc.Script.from({
      codeHash: l.code_hash as ccc.HexLike,
      hashType: l.hash_type as ccc.HashTypeLike,
      args: l.args as ccc.HexLike,
    }).hash();
  } catch {
    return null;
  }
}

function parseObject(obj: unknown): { entry: RegistryEntry; order: [bigint, bigint, bigint] } | null {
  if (obj === null || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const output = o.output as Record<string, unknown> | undefined;
  const outPoint = o.out_point as Record<string, unknown> | undefined;
  if (!output || !outPoint) return null;
  if (output.type !== null && output.type !== undefined) return null; // registry cells carry no type
  const record = decodeRegistryData(o.output_data);
  const lock_hash = rawLockHash(output.lock);
  if (!record || !lock_hash) return null;
  try {
    const block = BigInt(o.block_number as string);
    const txIndex = BigInt((o.tx_index as string | undefined) ?? "0x0");
    const index = BigInt(outPoint.index as string);
    if (typeof outPoint.tx_hash !== "string" || !/^0x[0-9a-f]{64}$/.test(outPoint.tx_hash)) return null;
    return {
      entry: {
        ...record,
        lock_hash,
        block_number: Number(block),
        out_point: { tx_hash: outPoint.tx_hash, index: outPoint.index as string },
      },
      order: [block, txIndex, index],
    };
  } catch {
    return null;
  }
}

function newer(a: [bigint, bigint, bigint], b: [bigint, bigint, bigint]): boolean {
  for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  return false;
}

/**
 * The MUCPROV1 cells of the configured registrant locks: one exact-lock indexer search per lock
 * with an output_data prefix filter, newest first, at most 10 pages per lock. Malformed cells,
 * and cells not under the searched lock, are skipped; on a duplicate id the newest block wins
 * (across locks too). Throws when the indexer fails, so the caller can fall back.
 */
export async function fetchRegistry(
  client: { requestor: RawRpc },
  opts: { locks: readonly RegistryLock[] },
): Promise<RegistryEntry[]> {
  const best = new Map<string, { entry: RegistryEntry; order: [bigint, bigint, bigint] }>();
  for (const lock of opts.locks.slice(0, MAX_REGISTRY_LOCKS)) {
    const lockHash = rawLockHash(lock);
    if (!lockHash) continue;
    for (const parsed of await searchLock(client, lock)) {
      if (parsed.entry.lock_hash !== lockHash) continue; // the node answered for another lock
      const prev = best.get(parsed.entry.id);
      if (!prev || newer(parsed.order, prev.order)) best.set(parsed.entry.id, parsed);
    }
  }
  return [...best.values()]
    .sort((a, b) => (newer(a.order, b.order) ? -1 : newer(b.order, a.order) ? 1 : 0))
    .map((p) => p.entry);
}

async function searchLock(
  client: { requestor: RawRpc },
  lock: RegistryLock,
): Promise<Array<{ entry: RegistryEntry; order: [bigint, bigint, bigint] }>> {
  const searchKey = {
    script: lock,
    script_type: "lock",
    script_search_mode: "exact",
    filter: { output_data: REGISTRY_PREFIX_HEX, output_data_filter_mode: "prefix" },
    with_data: true,
  };
  const found: Array<{ entry: RegistryEntry; order: [bigint, bigint, bigint] }> = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_REGISTRY_PAGES; page++) {
    const params: unknown[] = [searchKey, "desc", `0x${REGISTRY_PAGE_SIZE.toString(16)}`];
    if (after !== undefined) params.push(after);
    const res = (await client.requestor.request("get_cells", params)) as
      | { objects?: unknown; last_cursor?: unknown }
      | null
      | undefined;
    if (!res || !Array.isArray(res.objects)) throw new Error("indexer get_cells: malformed response");
    if (res.objects.length === 0) break; // exhausted
    for (const obj of res.objects) {
      const parsed = parseObject(obj);
      if (parsed) found.push(parsed);
    }
    const cursor = res.last_cursor;
    // A real node answers "0x" on an exhausted scan, and get_cells(after: "0x") returns nothing
    // forever. Never pass it back.
    if (typeof cursor !== "string" || cursor === "0x" || cursor === "") break;
    after = cursor;
  }
  return found;
}

// --- SSRF guard -------------------------------------------------------------------------------

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96],
] as const) PRIVATE.addSubnet(net, prefix, "ipv6");
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

type AddrClass = "public" | "loopback" | "private";

export function classifyAddress(addr: string): AddrClass {
  let a = addr.replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped) a = mapped[1]!;
  const family = isIP(a);
  if (family === 0) return "private"; // not an address: refuse
  const type = family === 4 ? "ipv4" : "ipv6";
  if (LOOPBACK.check(a, type)) return "loopback";
  if (PRIVATE.check(a, type)) return "private";
  return "public";
}

export type Lookup = (host: string) => Promise<string[]>;
const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address);

/**
 * Whether a registry url may be fetched: http(s) only, and its host (an IP literal, or every
 * address its name resolves to) must not be loopback, private, link-local or otherwise
 * non-public. Loopback is allowed only with `allowLoopback` (local runs).
 */
export async function isFetchableRegistryUrl(
  url: string,
  opts: { allowLoopback: boolean; lookup?: Lookup },
): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else if (host === "localhost" || host.endsWith(".localhost")) addrs = ["127.0.0.1"];
  else {
    try {
      addrs = await (opts.lookup ?? defaultLookup)(host);
    } catch {
      return false;
    }
  }
  if (addrs.length === 0) return false;
  return addrs.every((a) => isAllowedAddress(a, opts.allowLoopback));
}

function isAllowedAddress(addr: string, allowLoopback: boolean): boolean {
  const c = classifyAddress(addr);
  return c === "public" || (c === "loopback" && allowLoopback);
}

/**
 * A `net` lookup that resolves the name ITSELF at connect time and refuses unless every address
 * is allowed, so the socket can only go to an address that was checked: there is no second,
 * unchecked resolution for a DNS-rebinding host to win. IP-literal hosts never reach a lookup;
 * those are fully decided by isFetchableRegistryUrl.
 */
export function pinnedLookup(opts: { allowLoopback: boolean; lookup?: Lookup }): LookupFunction {
  const resolve = opts.lookup ?? defaultLookup;
  return ((hostname: string, options: { all?: boolean }, callback: (...a: unknown[]) => void) => {
    resolve(hostname).then(
      (addrs) => {
        if (addrs.length === 0 || !addrs.every((a) => isAllowedAddress(a, opts.allowLoopback))) {
          const err = Object.assign(new Error(`registry host ${hostname} resolves to a non-public address`), { code: "EREGISTRYADDR" });
          callback(err);
        } else if (options?.all) {
          callback(null, addrs.map((address) => ({ address, family: isIP(address) })));
        } else {
          callback(null, addrs[0], isIP(addrs[0]!));
        }
      },
      (e: unknown) => callback(e instanceof Error ? e : new Error(String(e))),
    );
  }) as unknown as LookupFunction;
}

/** fetch for registry urls: undici with the connect-time pin, redirects always refused. */
export function createPinnedFetch(opts: { allowLoopback: boolean; lookup?: Lookup }): FetchLike {
  const dispatcher = new Agent({ connect: { lookup: pinnedLookup(opts) } });
  return (url, init) =>
    undiciFetch(url, { ...(init as Parameters<typeof undiciFetch>[1]), redirect: "error", dispatcher }) as unknown as Promise<Response>;
}

// --- provider source --------------------------------------------------------------------------

export interface RegistryDirectoryOpts {
  allowLoopback: boolean;
  lookup?: Lookup;
  now?: () => number;
  timeoutMs?: number;
  log?: (line: string) => void;
  /** Registrant locks to search (REGISTRY_LOCKS). */
  locks?: readonly RegistryLock[];
  fetchRegistry?: () => Promise<RegistryEntry[]>;
  /** Overall deadline for one registry read; default 8 s. */
  deadlineMs?: number;
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`registry read exceeded ${ms} ms`)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

type DirectoryState =
  | { at: number; kind: "good"; entries: RegistryEntry[]; registered: number; dir: ProviderDirectory; emptyLogged: boolean }
  | { at: number; kind: "fallback" };

/**
 * `/api/providers` from the chain. One registry read (indexer + DNS pre-checks) has an overall
 * 8 s deadline; a failure or timeout falls back to `providers.json` for 60 s, unless a good list
 * already exists, which is then kept (and retried after 60 s). After a good read
 * the list is cached 60 s, then served stale while ONE background refresh runs. At most 20
 * entries with a fetchable url are polled through ProviderDirectory (pinned fetch), and an online
 * provider whose `/info.fnn_pubkey` differs from its registry cell is dropped. When nothing
 * usable is left, `providers.json` answers (logged once per read).
 */
export class RegistryDirectory implements ProviderSource {
  private state: DirectoryState | undefined;
  private inflight: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly client: { requestor: RawRpc },
    private readonly fallback: ProviderSource,
    private readonly opts: RegistryDirectoryOpts,
  ) {
    this.now = opts.now ?? Date.now;
    this.fetchImpl = createPinnedFetch(opts);
  }

  async list(): Promise<ProviderEntry[]> {
    const stale = !this.state || this.now() - this.state.at >= REGISTRY_CACHE_MS;
    if (stale) {
      const refreshing = this.startRefresh();
      // Stale-while-revalidate only from a good list; with none (or a fallback), wait (<= 8 s).
      if (this.state?.kind !== "good") await refreshing;
    }
    const state = this.state!;
    if (state.kind === "fallback") return this.fallback.list();
    const byUrl = new Map(state.entries.map((e) => [e.url, e]));
    const out: ProviderEntry[] = [];
    for (const p of await state.dir.list()) {
      const reg = byUrl.get(p.url);
      if (!reg) continue;
      if (p.online && normalizeNodePubkey(p.fnn_pubkey) !== reg.fnn_pubkey) continue; // impostor /info
      out.push({ ...p, registry: { id: reg.id, lock_hash: reg.lock_hash, block_number: reg.block_number } });
    }
    if (out.length === 0) {
      if (!state.emptyLogged) {
        state.emptyLogged = true;
        this.opts.log?.(
          `no usable registry entries (${state.registered} registered, ${state.entries.length} fetchable, 0 left after the /info pubkey check); using providers.json`,
        );
      }
      return this.fallback.list();
    }
    return out;
  }

  /** Single-flight: every caller during a refresh shares it. Never rejects. */
  private startRefresh(): Promise<void> {
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async refresh(): Promise<void> {
    try {
      const { registered, kept } = await withDeadline(this.read(), this.opts.deadlineMs ?? REGISTRY_DEADLINE_MS);
      this.state = {
        at: this.now(),
        kind: "good",
        entries: kept,
        registered,
        // The pre-check in read() is only a cheap early filter; the pinned fetch is the guard.
        dir: new ProviderDirectory(kept.map((e) => e.url), {
          now: this.opts.now,
          timeoutMs: this.opts.timeoutMs,
          fetchImpl: this.fetchImpl,
        }),
        emptyLogged: false,
      };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (this.state?.kind === "good") {
        // Keep the last good list; only record when we tried, so the retry waits the normal 60 s.
        this.opts.log?.(`registry read failed, keeping the last good list: ${why}`);
        this.state = { ...this.state, at: this.now() };
      } else {
        this.opts.log?.(`registry read failed, using providers.json: ${why}`);
        this.state = { at: this.now(), kind: "fallback" };
      }
    }
  }

  private async read(): Promise<{ registered: number; kept: RegistryEntry[] }> {
    const entries = await (this.opts.fetchRegistry ?? (() => fetchRegistry(this.client, { locks: this.opts.locks ?? [] })))();
    const kept: RegistryEntry[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
      if (kept.length >= MAX_REGISTRY_ENTRIES) break;
      if (seen.has(e.url)) continue; // two ids on one url: the newer one keeps it
      if (!(await isFetchableRegistryUrl(e.url, this.opts))) continue;
      seen.add(e.url);
      kept.push(e);
    }
    return { registered: entries.length, kept };
  }
}
