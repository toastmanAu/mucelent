// Minimal CKB helpers for the listener node: full-format address encoding and a capacity
// lookup through a CKB indexer RPC. Responses are untrusted and validated.

export interface Script {
  code_hash: string;
  hash_type: "data" | "type" | "data1" | "data2";
  args: string;
}

export const DEFAULT_CKB_RPC_URL = "https://testnet.ckbapp.dev/";
const CKB_RPC_TIMEOUT_MS = 15_000;

// ---- address (RFC 0021 full format, bech32m) ------------------------------------------

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST = 0x2bc830a3;
const HASH_TYPE_BYTE: Record<Script["hash_type"], number> = { data: 0, type: 1, data1: 2, data2: 4 };

function polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
  }
  return chk >>> 0;
}

function to5bit(bytes: number[]): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

function hexBytes(h: string): number[] {
  const s = h.replace(/^0x/, "");
  const out: number[] = [];
  for (let i = 0; i < s.length; i += 2) out.push(parseInt(s.slice(i, i + 2), 16));
  return out;
}

/** CKB full address for a lock script. `hrp` is "ckt" (testnet) or "ckb" (mainnet). */
export function lockToAddress(lock: Script, hrp: "ckt" | "ckb" = "ckt"): string {
  const payload = [0x00, ...hexBytes(lock.code_hash), HASH_TYPE_BYTE[lock.hash_type], ...hexBytes(lock.args)];
  const data = to5bit(payload);
  const hrpExpand = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const mod = polymod([...hrpExpand, ...data, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...checksum].map((x) => CHARSET[x]).join("");
}

// ---- capacity ----------------------------------------------------------------------------

export class CkbRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CkbRpcError";
  }
}

/** Total live capacity (shannons) of cells under `lock`, via the indexer's get_cells_capacity. */
export async function getCellsCapacity(url: string, lock: Script, fetchImpl: typeof fetch = fetch): Promise<bigint> {
  let body: unknown;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_cells_capacity", params: [{ script: lock, script_type: "lock" }] }),
      signal: AbortSignal.timeout(CKB_RPC_TIMEOUT_MS),
    });
    if (!res.ok) throw new CkbRpcError(`CKB RPC returned HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    if (e instanceof CkbRpcError) throw e;
    throw new CkbRpcError(`CKB RPC unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  const o = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (o["error"] !== undefined) throw new CkbRpcError("CKB RPC returned an error");
  // A lock that never held a cell is reported as result null by some indexers.
  if (o["result"] === null) return 0n;
  const r = typeof o["result"] === "object" && o["result"] !== null ? (o["result"] as Record<string, unknown>) : null;
  const cap = r?.["capacity"];
  if (typeof cap !== "string" || !/^0x[0-9a-fA-F]{1,32}$/.test(cap)) throw new CkbRpcError("CKB RPC: malformed capacity");
  return BigInt(cap);
}
