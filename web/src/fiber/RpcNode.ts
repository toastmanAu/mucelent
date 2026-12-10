import { DEFAULT_CKB_RPC_URL, getCellsCapacity, type Script } from "./ckb";
import {
  FiberError,
  FiberNodeBase,
  FiberProtocolError,
  FiberRpcError,
  FiberUnavailableError,
  WrongNetworkError,
  type NodeTiming,
} from "./ListenerNode";

export { WrongNetworkError };

const RPC_TIMEOUT_MS = 15_000;

export class InvalidNodeUrlError extends FiberError {}

export interface RpcNodeOptions {
  /** Optional auth (e.g. a biscuit token); sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** CKB indexer RPC used for the on-chain balance. */
  ckbRpcUrl?: string;
  timing?: Partial<NodeTiming>;
  fetch?: typeof fetch;
  ckbFetch?: typeof fetch;
}

/**
 * The listener's own fnn ("bring your own node"), reached over its JSON-RPC.
 *
 * Warning: the URL should be `http://localhost:...` or another host you trust completely. This
 * node holds your channel funds and its RPC can spend them; never point it at a node you do not
 * run yourself, and never expose an fnn RPC port to the internet.
 */
export class RpcNode extends FiberNodeBase {
  readonly url: string;
  private readonly token: string | undefined;
  private readonly ckbRpcUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ckbFetch: typeof fetch;
  private nextId = 1;

  constructor(url: string, opts: RpcNodeOptions = {}) {
    super(opts.timing);
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new InvalidNodeUrlError("the Fiber node URL is not a valid URL");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new InvalidNodeUrlError(`the Fiber node URL must be http(s), not ${u.protocol}`);
    }
    this.url = u.href;
    this.token = opts.token || undefined;
    this.ckbRpcUrl = opts.ckbRpcUrl ?? DEFAULT_CKB_RPC_URL;
    this.fetchImpl = opts.fetch ?? ((...a) => fetch(...a));
    this.ckbFetch = opts.ckbFetch ?? ((...a) => fetch(...a));
  }

  /** fnn dials plain TCP natively and has no TLS (wss) transport. */
  protected get nativeTransport(): boolean {
    return true;
  }

  async start(): Promise<void> {
    await this.loadNodeInfo();
  }

  async exportKey(): Promise<string> {
    throw new FiberError("the key is held by your own fnn node; back it up there");
  }

  protected fetchCapacity(lock: Script): Promise<bigint> {
    return getCellsCapacity(this.ckbRpcUrl, lock, this.ckbFetch);
  }

  protected async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    let body: unknown;
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params === undefined ? [] : [params] }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      if (!res.ok) throw new FiberUnavailableError(`${method}: node returned HTTP ${res.status}`);
      try {
        body = await res.json();
      } catch {
        throw new FiberProtocolError(`${method}: response is not valid JSON`);
      }
    } catch (e) {
      if (e instanceof FiberError) throw e;
      throw new FiberUnavailableError(`${method}: node unreachable (${e instanceof Error ? e.name : "error"})`);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new FiberProtocolError(`${method}: response is not a JSON-RPC object`);
    }
    const o = body as Record<string, unknown>;
    if (o["error"] !== undefined && o["error"] !== null) {
      const err = typeof o["error"] === "object" ? (o["error"] as Record<string, unknown>) : {};
      const msg = typeof err["message"] === "string" ? err["message"].slice(0, 500) : "error";
      const code = typeof err["code"] === "number" ? err["code"] : null;
      throw new FiberRpcError(method, msg, code);
    }
    if (!("result" in o)) throw new FiberProtocolError(`${method}: response has no result`);
    return o["result"];
  }
}
