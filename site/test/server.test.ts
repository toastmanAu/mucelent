import { ccc } from "@ckb-ccc/core";
import { serve, type ServerType } from "@hono/node-server";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LimitStore } from "../src/limits.js";
import { createApp, type AppDeps } from "../src/server.js";
import { PreBroadcastError, UncertainBroadcastError, type Faucet } from "../src/topup.js";
import { DUMMY_KEY, FakeChainClient } from "./fake-chain.js";

const FAUCET_URL = "https://faucet.nervos.org";
const TX: ccc.Hex = `0x${"cd".repeat(32)}`;
const pub = (n: number) => "02" + n.toString(16).padStart(64, "0");

class FakeFaucet implements Faucet {
  calls: ccc.Script[] = [];
  inFlight = 0;
  peak = 0;
  fail: Error | undefined;
  delayMs = 0;
  async send(lock: ccc.Script): Promise<ccc.Hex> {
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      this.calls.push(lock);
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      if (this.fail) throw this.fail;
      return TX;
    } finally {
      this.inFlight--;
    }
  }
}

let client: FakeChainClient;
let address: string;
/** A distinct testnet address per n (same lock code, different args). */
let addr: (n: number) => string;
let mainnetAddress: string;
let faucet: FakeFaucet;
let logs: string[];
let deps: AppDeps;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  client = new FakeChainClient();
  const lock = (await new ccc.SignerCkbPrivateKey(client, "0x" + "44".repeat(32)).getRecommendedAddressObj()).script;
  address = ccc.Address.fromScript(lock, client).toString();
  addr = (n) => ccc.Address.fromScript(
    ccc.Script.from({ ...lock, args: `0x${n.toString(16).padStart(40, "0")}` }), client).toString();
  mainnetAddress = ccc.Address.fromScript(lock, new ccc.ClientPublicMainnet()).toString();
  faucet = new FakeFaucet();
  logs = [];
  deps = {
    faucet,
    limits: new LimitStore(join(mkdtempSync(join(tmpdir(), "mucelent-site-")), "limits.sqlite")),
    providers: { list: async () => [{ url: "http://127.0.0.1:8500", online: false }] },
    client,
    webDist: join(tmpdir(), "mucelent-no-such-dist"),
    log: (line) => logs.push(line),
    secrets: [DUMMY_KEY],
  };
  app = createApp(deps);
});

function topup(body: unknown, opts: { ip?: string; cf?: string; raw?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.cf) headers["cf-connecting-ip"] = opts.cf;
  return app.request(
    "/api/topup",
    { method: "POST", headers, body: opts.raw ?? JSON.stringify(body) },
    { incoming: { socket: { remoteAddress: opts.ip ?? "127.0.0.1" } } },
  );
}

describe("POST /api/topup", () => {
  it("returns {txHash} and sends to the address's lock", async () => {
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ txHash: TX });
    expect(faucet.calls).toHaveLength(1);
    expect(ccc.Address.fromScript(faucet.calls[0]!, client).toString()).toBe(address);
  });

  it("limit reached returns 429 with faucet link (same nodePubkey)", async () => {
    expect((await topup({ address, nodePubkey: pub(1) }, { cf: "203.0.113.1" })).status).toBe(200);
    const res = await topup({ address, nodePubkey: pub(1) }, { cf: "203.0.113.2" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ reason: "node_already_funded", faucetUrl: FAUCET_URL });
    expect(faucet.calls).toHaveLength(1);
  });

  it("limit reached returns 429 with faucet link (fourth from one IP in 24 h)", async () => {
    for (const n of [1, 2, 3]) {
      expect((await topup({ address: addr(n), nodePubkey: pub(n) }, { cf: "203.0.113.9" })).status).toBe(200);
    }
    const res = await topup({ address: addr(4), nodePubkey: pub(4) }, { cf: "203.0.113.9" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ reason: "ip_daily_limit", faucetUrl: FAUCET_URL });
  });

  it("the same address from a new IP and a new node key is refused (one payout per lock, ever)", async () => {
    expect((await topup({ address, nodePubkey: pub(1) }, { cf: "203.0.113.1" })).status).toBe(200);
    const res = await topup({ address, nodePubkey: pub(2) }, { cf: "198.51.100.77" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ reason: "address_already_funded", faucetUrl: FAUCET_URL });
    expect(faucet.calls).toHaveLength(1);
  });

  it("an IPv6 /48 sibling is counted with its neighbours", async () => {
    for (const n of [1, 2, 3]) {
      const cf = `2001:db8:77:${n}::1`; // a different /64 each time, one /48
      expect((await topup({ address: addr(n), nodePubkey: pub(n) }, { cf })).status).toBe(200);
    }
    const res = await topup({ address: addr(4), nodePubkey: pub(4) }, { cf: "2001:db8:77:ffff::5" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ reason: "ip_daily_limit", faucetUrl: FAUCET_URL });
  });

  it("the global daily cap trips across many clients", async () => {
    deps = { ...deps, limits: new LimitStore(join(mkdtempSync(join(tmpdir(), "mucelent-site-")), "limits.sqlite"), { globalDailyLimit: 3 }) };
    app = createApp(deps);
    for (const n of [1, 2, 3]) {
      expect((await topup({ address: addr(n), nodePubkey: pub(n) }, { cf: `203.0.113.${n}` })).status).toBe(200);
    }
    const res = await topup({ address: addr(4), nodePubkey: pub(4) }, { cf: "203.0.113.4" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ reason: "faucet_daily_limit", faucetUrl: FAUCET_URL });
    expect(faucet.calls).toHaveLength(3);
  });

  it("the pubkey limit keys on the normalised key (0x / uppercase are the same node)", async () => {
    const hex = "ab".repeat(32);
    expect((await topup({ address, nodePubkey: "0x03" + hex.toUpperCase() })).status).toBe(200);
    const res = await topup({ address: addr(2), nodePubkey: "03" + hex }, { cf: "203.0.113.50" });
    expect(res.status).toBe(429);
    expect((await res.json()).reason).toBe("node_already_funded");
  });

  it("a spoofed CF-Connecting-IP from a non-loopback peer is ignored", async () => {
    for (const n of [1, 2, 3]) {
      const res = await topup({ address: addr(n), nodePubkey: pub(n) }, { ip: "10.0.0.5", cf: `203.0.113.${n}` });
      expect(res.status).toBe(200);
    }
    const res = await topup({ address: addr(4), nodePubkey: pub(4) }, { ip: "10.0.0.5", cf: "203.0.113.200" });
    expect(res.status).toBe(429);
    expect((await res.json()).reason).toBe("ip_daily_limit");
  });

  it("returns 400 for a mainnet address", async () => {
    const res = await topup({ address: mainnetAddress, nodePubkey: pub(1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ reason: "invalid_address" });
    expect(faucet.calls).toHaveLength(0);
  });

  it("returns 400 for an unparseable address, a bad pubkey or a bad body", async () => {
    expect((await topup({ address: "ckt1nope", nodePubkey: pub(1) })).status).toBe(400);
    expect((await topup({ address, nodePubkey: "04" + "ab".repeat(32) })).status).toBe(400);
    expect((await topup({ address })).status).toBe(400);
    expect((await topup(null, { raw: "{not json" })).status).toBe(400);
    expect((await topup(null, { raw: "[1]" })).status).toBe(400);
    expect(faucet.calls).toHaveLength(0);
  });

  it("rejects a body over 2 KB with 413", async () => {
    const res = await topup({ address, nodePubkey: pub(1), pad: "x".repeat(2100) });
    expect(res.status).toBe(413);
    expect(faucet.calls).toHaveLength(0);
  });

  it("releases the reservation when the failure is provably pre-broadcast", async () => {
    faucet.fail = new PreBroadcastError("input collection failed");
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(res.status).toBe(503);
    expect((await res.json()).reason).toBe("faucet_unavailable");
    faucet.fail = undefined;
    expect((await topup({ address, nodePubkey: pub(1) })).status).toBe(200);
  });

  it("keeps the reservation when sendTransaction itself failed (ambiguous)", async () => {
    faucet.fail = new Error("timeout after 30s");
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(res.status).toBe(502);
    expect((await res.json()).reason).toBe("topup_uncertain");
    faucet.fail = undefined;
    const again = await topup({ address, nodePubkey: pub(1) });
    expect(again.status).toBe(429);
  });

  it("a broadcast tx returns {txHash} even when recording it fails; the reservation stays", async () => {
    const limits = deps.limits;
    const realConfirm = limits.confirm.bind(limits);
    limits.confirm = () => {
      throw new Error("SQLITE_BUSY: database is locked");
    };
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ txHash: TX });
    expect(logs.join("\n")).toMatch(/confirm failed.*SQLITE_BUSY/);
    expect(logs.join("\n")).toContain(TX);
    limits.confirm = realConfirm;
    expect((await topup({ address, nodePubkey: pub(1) })).status).toBe(429);
  });

  it("a node answering a different hash is uncertain: 502 with the signed hash, reservation kept", async () => {
    const signed: ccc.Hex = `0x${"ab".repeat(32)}`;
    faucet.fail = new UncertainBroadcastError("node answered another hash", signed);
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.reason).toBe("topup_uncertain");
    expect(body.txHash).toBe(signed);
    expect(logs.join("\n")).toContain(signed);
    faucet.fail = undefined;
    expect((await topup({ address, nodePubkey: pub(1) })).status).toBe(429);
  });

  it("a send that throws after signing returns 502 with the signed hash end to end; reservation kept", async () => {
    // The real faucet over the in-memory chain, with the node's send failing (timeout/hang-up).
    const { createFaucet } = await import("../src/topup.js");
    const signer = new ccc.SignerCkbPrivateKey(client, DUMMY_KEY);
    client.fund((await signer.getRecommendedAddressObj()).script, [5000n * 100_000_000n]);
    client.sendError = new Error("timeout after 30s");
    app = createApp({ ...deps, faucet: createFaucet(signer) });
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.reason).toBe("topup_uncertain");
    expect(body.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(logs.join("\n")).toContain(body.txHash);
    client.sendError = undefined;
    expect((await topup({ address, nodePubkey: pub(1) })).status).toBe(429);
  });

  it("two concurrent requests for one node pay once", async () => {
    faucet.delayMs = 20;
    const [a, b] = await Promise.all([
      topup({ address, nodePubkey: pub(1) }, { cf: "203.0.113.1" }),
      topup({ address, nodePubkey: pub(1) }, { cf: "203.0.113.2" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 429]);
    expect(faucet.calls).toHaveLength(1);
  });

  it("serialises sends: concurrent top-ups never overlap", async () => {
    faucet.delayMs = 10;
    const results = await Promise.all(
      [1, 2, 3].map((n) => topup({ address: addr(n), nodePubkey: pub(n) }, { cf: `203.0.113.${n}` })),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(faucet.peak).toBe(1);
  });

  it("logs time, truncated address and tx hash only, never the key", async () => {
    await topup({ address, nodePubkey: pub(1) });
    faucet.fail = new PreBroadcastError(`signer blew up with ${DUMMY_KEY}`);
    await topup({ address, nodePubkey: pub(2) });
    const all = logs.join("\n");
    expect(all).toContain(TX);
    expect(all).toContain(address.slice(0, 12));
    expect(all).not.toContain(address);
    expect(all).not.toContain(DUMMY_KEY.slice(2));
    expect(logs[0]).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("an error response never carries the key", async () => {
    faucet.fail = new PreBroadcastError(`bad ${DUMMY_KEY}`);
    const res = await topup({ address, nodePubkey: pub(1) });
    expect(await res.text()).not.toContain(DUMMY_KEY.slice(2));
  });
});

describe("GET /api/providers", () => {
  it("returns the directory list", async () => {
    const res = await app.request("/api/providers");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ url: "http://127.0.0.1:8500", online: false }]);
  });
});

describe("static web app and headers", () => {
  const isolated = (res: Response) => {
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
  };

  it("returns a plain 404 for non-API paths when web/dist is missing", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(404);
    isolated(res);
    expect((await app.request("/anything.js")).status).toBe(404);
  });

  it("returns a JSON 404 for an unknown API path", async () => {
    const res = await app.request("/api/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ reason: "not_found" });
  });

  it("serves web/dist with COOP/COEP when it exists", async () => {
    const dist = mkdtempSync(join(tmpdir(), "mucelent-dist-"));
    writeFileSync(join(dist, "index.html"), "<!doctype html><p>hi</p>");
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
    const withDist = createApp({ ...deps, webDist: dist });
    const index = await withDist.request("/");
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("<p>hi</p>");
    isolated(index);
    const js = await withDist.request("/assets/app.js");
    expect(js.status).toBe(200);
    isolated(js);
    expect((await withDist.request("/../package.json")).status).toBe(404);
  });

  it("sends a strict Content-Security-Policy on the app and the API", async () => {
    const dist = mkdtempSync(join(tmpdir(), "mucelent-dist-"));
    writeFileSync(join(dist, "index.html"), "<!doctype html><p>hi</p>");
    const withDist = createApp({ ...deps, webDist: dist });
    for (const res of [await withDist.request("/"), await withDist.request("/api/providers"), await withDist.request("/nope")]) {
      const csp = res.headers.get("content-security-policy") ?? "";
      const d = Object.fromEntries(csp.split(";").map((x) => x.trim()).filter(Boolean)
        .map((x) => { const [k, ...v] = x.split(/\s+/); return [k, v.join(" ")]; }));
      expect(d["default-src"]).toBe("'self'");
      expect(d["script-src"]).toBe("'self' 'wasm-unsafe-eval'");
      expect(d["object-src"]).toBe("'none'");
      expect(d["base-uri"]).toBe("'none'");
      expect(d["frame-ancestors"]).toBe("'none'");
      expect(d["connect-src"]).toContain("'self'");
      expect(d["connect-src"]).toContain("http://127.0.0.1:*"); // a bring-your-own node's RPC
      expect(csp).not.toMatch(/'unsafe-eval'|script-src[^;]*'unsafe-inline'/);
    }
  });

  it("puts COOP/COEP on API and error responses too", async () => {
    isolated(await app.request("/api/providers"));
    isolated(await topup({ address: "bad", nodePubkey: pub(1) }));
    isolated(await topup({ address, nodePubkey: pub(1), pad: "x".repeat(2100) }));
  });
});

describe("over a real socket", () => {
  let server: ServerType | undefined;
  afterEach(() => server?.close());

  it("reads the peer address from the node socket (CF header honoured from loopback)", async () => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((r) => server!.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const n of [1, 2, 3, 4]) {
      const res = await fetch(`${base}/api/topup`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": `203.0.113.${n}` },
        body: JSON.stringify({ address: addr(n), nodePubkey: pub(n) }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    }
  });
});

describe("IPv6 clients", () => {
  it("count against one /48 bucket (so also one /64)", async () => {
    for (const n of [1, 2, 3]) {
      expect((await topup({ address: addr(n), nodePubkey: pub(n) }, { cf: `2001:db8:1:2::${n}` })).status).toBe(200);
    }
    const res = await topup({ address: addr(4), nodePubkey: pub(4) }, { cf: "2001:db8:1:2:ffff::9" });
    expect(res.status).toBe(429);
    expect((await res.json()).reason).toBe("ip_daily_limit");
  });
});
