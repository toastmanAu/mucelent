// Client for the site's own `POST /api/topup` (site/src/server.ts): 1,000 testnet CKB sent to
// the listener's node address, rate-limited per node pubkey and per IP.
//
// The response is treated as untrusted: only a 0x + 64 hex tx hash counts as a success, and the
// faucet link is used only if it is https (otherwise the public faucet below).

export const FAUCET_URL = "https://faucet.nervos.org/";
export const TOPUP_CKB = 1_000;
const TOPUP_TIMEOUT_MS = 60_000;
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;

export type TopupResult =
  | { ok: true; txHash: string }
  /**
   * limit: this node or IP already had its top-up (429).
   * uncertain: the faucet may have sent it (502 topup_uncertain, or a 200 we cannot read).
   * unavailable: anything else; nothing is known to have been sent.
   */
  | { ok: false; kind: "limit" | "uncertain" | "unavailable"; faucetUrl: string };

export interface TopupOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

function safeFaucetUrl(v: unknown): string {
  if (typeof v !== "string") return FAUCET_URL;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.href : FAUCET_URL;
  } catch {
    return FAUCET_URL;
  }
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const v: unknown = await res.json();
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function requestTopup(address: string, nodePubkey: string, opts: TopupOptions = {}): Promise<TopupResult> {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const timeout = AbortSignal.timeout(TOPUP_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await doFetch("/api/topup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, nodePubkey }),
      signal,
    });
  } catch (e) {
    // The caller going away is not a top-up outcome: let it propagate.
    if (opts.signal?.aborted) throw e;
    return { ok: false, kind: "unavailable", faucetUrl: FAUCET_URL };
  }
  const body = await readJson(res);
  const faucetUrl = safeFaucetUrl(body["faucetUrl"]);
  if (res.status === 200) {
    const h = typeof body["txHash"] === "string" ? body["txHash"].toLowerCase() : "";
    return TX_HASH_RE.test(h) ? { ok: true, txHash: h } : { ok: false, kind: "uncertain", faucetUrl };
  }
  if (res.status === 429) return { ok: false, kind: "limit", faucetUrl };
  if (res.status === 502 && body["reason"] === "topup_uncertain") return { ok: false, kind: "uncertain", faucetUrl };
  return { ok: false, kind: "unavailable", faucetUrl };
}
