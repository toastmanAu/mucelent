// The listener node for Playwright runs ONLY. main.tsx loads this file through a dynamic import
// guarded by `import.meta.env.MODE === "e2e"`, so production builds never contain it;
// scripts/check-no-fakes.mjs greps the build for E2E_NODE_MARKER to prove that.
//
// It is FakeNode (in-memory channels, balance and peers), except that invoices and payments go
// to the e2e fake network in web/e2e/fakeProvider.ts. That is what lets the fake provider settle
// or cancel a hold invoice and this node learn the preimage, as a real Fiber network would. The
// network keeps the payments, so a page reload finds them again, like a real node's store.

import { FakeFiberStore, FakeNode } from "../fiber/FakeNode";
import { FiberRpcError, FiberUnavailableError, SHANNONS_PER_CKB } from "../fiber/ListenerNode";

export const E2E_NODE_MARKER = "mucelent-e2e-fake-node-do-not-ship";

const NETWORK_METHODS = new Set(["connect_peer", "parse_invoice", "send_payment", "get_payment"]);

export class E2eNode extends FakeNode {
  constructor(private readonly networkUrl: string) {
    super(new FakeFiberStore({ balanceShannons: 10_000n * SHANNONS_PER_CKB }), { pollMs: 150, maxBackoffMs: 600 });
  }

  protected override async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!NETWORK_METHODS.has(method)) return super.call(method, params);
    let body: { result?: unknown; error?: unknown };
    try {
      const res = await fetch(`${this.networkUrl}/fiber/${method}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params ?? {}),
      });
      body = (await res.json()) as typeof body;
    } catch (e) {
      throw new FiberUnavailableError(`${method}: ${E2E_NODE_MARKER} network unreachable (${String(e)})`);
    }
    if (typeof body.error === "string") throw new FiberRpcError(method, body.error);
    if (method === "connect_peer") {
      const pubkey = (body.result as { pubkey?: unknown } | undefined)?.pubkey;
      if (typeof pubkey === "string") this.store.peers.add(pubkey);
      return null;
    }
    return body.result;
  }
}

export function createE2eNode(): E2eNode {
  const cfg = (window as unknown as { __mucelentE2e?: { networkUrl?: unknown } }).__mucelentE2e;
  if (typeof cfg?.networkUrl !== "string") throw new Error(`${E2E_NODE_MARKER}: window.__mucelentE2e.networkUrl is not set`);
  return new E2eNode(cfg.networkUrl);
}
