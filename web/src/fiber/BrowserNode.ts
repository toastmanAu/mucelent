// The listener's Fiber node running in the page (fiber-js, wasm in workers).
//
// Privacy: everything this node owns (the key, fiber-js's IndexedDB database, its config) stays
// in this browser. Nothing here sends the key anywhere, and it is never logged. Peers learn only
// what Fiber itself tells them (the node pubkey, channel and payment messages).

import { openDB } from "idb";
import { parseDocument } from "yaml";
import { DEFAULT_CKB_RPC_URL, getCellsCapacity, type Script } from "./ckb";
import { bytesToHex, FiberNodeBase, FiberRpcError, hexToBytes, type NodeTiming } from "./ListenerNode";

/** The part of fiber-js's `Fiber` class this node uses (lets tests inject a stand-in). */
export interface FiberLike {
  getDefaultConfig(network: "mainnet" | "testnet", ckbRpcUrl: string): string;
  start(
    config: string, fiberKeyPair: Uint8Array, ckbSecretKey?: Uint8Array, chainSpec?: string,
    logLevel?: "trace" | "debug" | "info" | "error", databasePrefix?: string,
  ): Promise<void>;
  invokeCommand(name: string, args?: unknown[]): Promise<unknown>;
  stop(): Promise<void>;
}

export interface BrowserNodeOptions {
  /** Trusted CKB RPC (with indexer) used by fiber-js and for the balance. */
  ckbRpcUrl?: string;
  /** IndexedDB name prefix for fiber-js's own database. */
  dbPrefix?: string;
  /** IndexedDB database holding only the node key (separate from RequestsDb). */
  keyDbName?: string;
  timing?: Partial<NodeTiming>;
  createFiber?: () => FiberLike | Promise<FiberLike>;
  ckbFetch?: typeof fetch;
}

const KEY_STORE = "keys";
const KEY_ID = "node";
// The browser cannot dial tcp, so fnn's default tcp bootnodes are replaced with wss ones
// (the same pair the day-1 spike ran with).
const BROWSER_BOOTNODES = [
  "/dns4/thrall.fiber.channel/tcp/443/wss/p2p/Qmes1EBD4yNo9Ywkfe6eRw9tG1nVNGLDmMud1xJMsoYFKy",
  "/dns4/onyxia.fiber.channel/tcp/443/wss/p2p/QmdyQWjPtbK4NWWsvy8s69NGJaQULwgeQDT5ZpNDrTNaeV",
];
// secp256k1 group order: a secret key must be in [1, n-1].
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function validSecret(k: Uint8Array): boolean {
  const v = BigInt(bytesToHex(k));
  return v > 0n && v < SECP256K1_N;
}

const KEY_HEX_RE = /^0x[0-9a-f]{128}$/;

/** Splits the stored 64-byte secret into the fiber identity key and the CKB wallet key. */
function splitKey(hex: string): { fiberKey: Uint8Array; ckbKey: Uint8Array } {
  const all = hexToBytes(hex);
  return { fiberKey: all.slice(0, 32), ckbKey: all.slice(32) };
}
function validKeyHex(hex: string): boolean {
  if (!KEY_HEX_RE.test(hex)) return false;
  const { fiberKey, ckbKey } = splitKey(hex);
  return validSecret(fiberKey) && validSecret(ckbKey) && bytesToHex(fiberKey) !== bytesToHex(ckbKey);
}
function randomKeyHex(): string {
  for (;;) {
    const hex = bytesToHex(crypto.getRandomValues(new Uint8Array(64)));
    if (validKeyHex(hex)) return hex;
  }
}

/** fiber-js config for a browser node: dial-out only, wss bootnodes, no announced listener. */
export function browserConfig(defaultConfig: string): string {
  // failsafe keeps 0x… hashes as strings (the core schema turns them into numbers and the wasm
  // panics), but it cannot write booleans, so the one boolean is set by text replacement.
  const doc = parseDocument(defaultConfig, { schema: "failsafe" });
  doc.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
  doc.setIn(["fiber", "bootnode_addrs"], BROWSER_BOOTNODES);
  return doc.toString({ lineWidth: 0 }).replace(/announce_listening_addr: .*/, "announce_listening_addr: false");
}

/**
 * fiber-js node in this page. Keep the page open while a channel is being negotiated and while a
 * payment is Inflight: the node only runs while the page does.
 */
export class BrowserNode extends FiberNodeBase {
  private readonly ckbRpcUrl: string;
  private readonly dbPrefix: string;
  private readonly keyDbName: string;
  private readonly createFiber: () => FiberLike | Promise<FiberLike>;
  private readonly ckbFetch: typeof fetch | undefined;
  private fiber: FiberLike | null = null;
  private starting: Promise<void> | null = null;

  constructor(opts: BrowserNodeOptions = {}) {
    super(opts.timing);
    this.ckbRpcUrl = opts.ckbRpcUrl ?? DEFAULT_CKB_RPC_URL;
    this.dbPrefix = opts.dbPrefix ?? "/mucelent-node";
    this.keyDbName = opts.keyDbName ?? "mucelent-node-key";
    this.createFiber = opts.createFiber ?? (async () => new (await import("@nervosnetwork/fiber-js")).Fiber());
    this.ckbFetch = opts.ckbFetch;
  }

  start(): Promise<void> {
    this.starting ??= this.doStart().catch((e: unknown) => {
      this.starting = null;
      throw e;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    const { fiberKey, ckbKey } = splitKey(await this.loadOrCreateKey());
    const fiber = await this.createFiber();
    const config = browserConfig(fiber.getDefaultConfig("testnet", this.ckbRpcUrl));
    await fiber.start(config, fiberKey, ckbKey, undefined, "info", this.dbPrefix);
    this.fiber = fiber;
    await this.loadNodeInfo();
  }

  /** Stops fiber-js after its writes finish. */
  async stop(): Promise<void> {
    const f = this.fiber;
    this.fiber = null;
    this.starting = null;
    if (f) await f.stop();
  }

  /**
   * The node key as 0x-prefixed hex (64 bytes: the Fiber identity key, then the CKB wallet key),
   * for the listener's own backup. Creates the key if this browser has none yet.
   */
  async exportKey(): Promise<string> {
    return this.loadOrCreateKey();
  }

  /** Whether this browser already has a node key. Never creates one and never starts fiber-js. */
  async hasKey(): Promise<boolean> {
    return this.withKeyStore(async (get) => (await get()) !== undefined);
  }

  /**
   * Restores a key from exportKey's backup. Call before start(). A no-op if the same key is
   * already stored; refuses to replace a different one (its channels and funds depend on it).
   */
  async importKey(hex: string): Promise<void> {
    const want = hex.trim().toLowerCase();
    if (!validKeyHex(want)) throw new TypeError("not a Mucelent node key backup");
    const stored = await this.withKeyStore(async (get, put) => {
      const existing = await get();
      if (existing === undefined) await put(want);
      return existing ?? want;
    });
    if (stored !== want) throw new Error("a different node key is already stored in this browser; not replacing it");
  }

  protected fetchCapacity(lock: Script): Promise<bigint> {
    return getCellsCapacity(this.ckbRpcUrl, lock, this.ckbFetch);
  }

  protected async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.fiber) await this.start();
    const fiber = this.fiber;
    if (!fiber) throw new FiberRpcError(method, "node is not running");
    try {
      return await fiber.invokeCommand(method, params === undefined ? undefined : [params]);
    } catch (e) {
      throw new FiberRpcError(method, (e instanceof Error ? e.message : String(e)).slice(0, 500));
    }
  }

  /**
   * Reads the stored key, creating it on first use. The random bytes are drawn before the
   * transaction (IndexedDB transactions close across awaits), and the write only happens if no
   * key exists, so two tabs starting at once still end up with one key.
   */
  private loadOrCreateKey(): Promise<string> {
    const fresh = randomKeyHex();
    return this.withKeyStore(async (get, put) => {
      const existing = await get();
      if (existing !== undefined) return existing;
      await put(fresh);
      return fresh;
    });
  }

  /** One readwrite transaction on the key store. A stored value that is not a valid key is an error, never overwritten. */
  private async withKeyStore<T>(
    fn: (get: () => Promise<string | undefined>, put: (hex: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const db = await openDB(this.keyDbName, 1, {
      upgrade(d) { d.createObjectStore(KEY_STORE); },
    });
    try {
      const tx = db.transaction(KEY_STORE, "readwrite");
      const get = async (): Promise<string | undefined> => {
        const v: unknown = await tx.store.get(KEY_ID);
        if (v === undefined) return undefined;
        if (typeof v !== "string" || !validKeyHex(v)) throw new Error("the stored Fiber node key is unreadable; not replacing it");
        return v;
      };
      const put = async (hex: string): Promise<void> => { await tx.store.put(hex, KEY_ID); };
      const out = await fn(get, put);
      await tx.done;
      return out;
    } finally {
      db.close();
    }
  }
}
