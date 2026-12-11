import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderDirectory, loadProviderUrls } from "../src/providers.js";

const INFO = {
  id: "p1", name: "Provider One", price_shannons: 100, allowance: 3, costs: { song: 1 },
  kinds: ["song"], fnn_pubkey: "02" + "ab".repeat(32), fnn_ws_addr: "ws://x", queue_eta_s: 12,
};

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.closeAllConnections(), s.close();
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const json = (body: unknown) => (_req: unknown, res: import("node:http").ServerResponse) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

describe("ProviderDirectory", () => {
  it("passes /info through with url and online:true", async () => {
    let path = "";
    const url = await serve((req, res) => { path = req.url ?? ""; json(INFO)(req, res); });
    const list = await new ProviderDirectory([url]).list();
    expect(path).toBe("/info");
    expect(list).toEqual([{ ...INFO, url, online: true }]);
  });

  it("marks a provider that times out as offline within 2 s", async () => {
    const hang = await serve(() => { /* never answers */ });
    const ok = await serve(json(INFO));
    const t0 = Date.now();
    const list = await new ProviderDirectory([hang, ok]).list();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(2500);
    expect(list).toEqual([{ url: hang, online: false }, { ...INFO, url: ok, online: true }]);
  });

  it("marks unreachable, non-2xx, non-JSON and non-object answers offline", async () => {
    const dead = "http://127.0.0.1:9";
    const e500 = await serve((_q, res) => { res.statusCode = 500; res.end("{}"); });
    const html = await serve((_q, res) => res.end("<html>"));
    const arr = await serve(json([1, 2]));
    const list = await new ProviderDirectory([dead, e500, html, arr]).list();
    expect(list.map((p) => p.online)).toEqual([false, false, false, false]);
  });

  it("a provider cannot override url or online", async () => {
    const url = await serve(json({ ...INFO, url: "http://evil", online: "yes" }));
    const [p] = await new ProviderDirectory([url]).list();
    expect(p).toMatchObject({ url, online: true });
  });

  it("caches the list for 5 s", async () => {
    let hits = 0;
    const url = await serve((req, res) => { hits++; json(INFO)(req, res); });
    let now = 1_000_000;
    const dir = new ProviderDirectory([url], { now: () => now });
    await dir.list();
    now += 4_999;
    await Promise.all([dir.list(), dir.list()]);
    expect(hits).toBe(1);
    now += 2;
    await dir.list();
    expect(hits).toBe(2);
  });

  it("concurrent cold requests share one refresh", async () => {
    let hits = 0;
    const url = await serve((req, res) => { hits++; setTimeout(() => json(INFO)(req, res), 50); });
    const dir = new ProviderDirectory([url]);
    await Promise.all([dir.list(), dir.list(), dir.list()]);
    expect(hits).toBe(1);
  });
});

describe("loadProviderUrls", () => {
  const file = (body: string) => {
    const p = join(mkdtempSync(join(tmpdir(), "mucelent-prov-")), "providers.json");
    writeFileSync(p, body);
    return p;
  };
  it("reads a JSON array of http(s) base URLs and strips trailing slashes", () => {
    expect(loadProviderUrls(file('["http://127.0.0.1:8500/", "https://p.example"]'))).toEqual([
      "http://127.0.0.1:8500",
      "https://p.example",
    ]);
  });
  it("rejects a non-array or a non-http entry", () => {
    expect(() => loadProviderUrls(file('{"a":1}'))).toThrow();
    expect(() => loadProviderUrls(file('["file:///etc/passwd"]'))).toThrow();
  });
  it("the committed seed file lists the two public providers", () => {
    expect(loadProviderUrls(new URL("../providers.json", import.meta.url).pathname)).toEqual([
      "https://mucelent-a.wyltekindustries.com",
      "https://mucelent-b.wyltekindustries.com",
    ]);
  });
});
