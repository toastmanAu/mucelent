import { registrationUrl } from "../src/registry-tx.js";
import { ccc } from "@ckb-ccc/core";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { ProviderEntry, ProviderSource } from "../src/providers.js";
import {
  MAX_REGISTRY_DATA_BYTES,
  MAX_REGISTRY_ENTRIES,
  MAX_REGISTRY_LOCKS,
  MAX_REGISTRY_PAGES,
  REGISTRY_CACHE_MS,
  REGISTRY_PREFIX_HEX,
  RegistryDirectory,
  classifyAddress,
  decodeRegistryData,
  encodeRegistryData,
  fetchRegistry,
  isFetchableRegistryUrl,
  type RegistryEntry,
} from "../src/registry.js";
import { buildRegistrationTx, checkRegistrationTx } from "../src/registry-tx.js";
import { DUMMY_KEY, FakeChainClient } from "./fake-chain.js";

const PK_A = "02" + "aa".repeat(32);
const PK_B = "03" + "bb".repeat(32);
const LOCK = {
  code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
  hash_type: "type",
  args: "0x" + "45".repeat(20),
};
const LOCK_HASH = ccc.Script.from({ codeHash: LOCK.code_hash, hashType: "type", args: LOCK.args }).hash();

const utf8hex = (s: string) => ccc.hexFrom(new TextEncoder().encode(s));
const dataOf = (json: string) => utf8hex("MUCPROV1" + json);
let txn = 0;

/** One object as a real indexer's get_cells returns it (snake_case, hex numbers). */
function cellObj(data: string, block: number, opts: { type?: unknown; lock?: unknown } = {}) {
  txn++;
  return {
    block_number: `0x${block.toString(16)}`,
    out_point: { tx_hash: "0x" + txn.toString(16).padStart(64, "0"), index: "0x0" },
    output: { capacity: "0x4a817c800", lock: opts.lock ?? LOCK, type: opts.type ?? null },
    output_data: data,
    tx_index: "0x1",
  };
}
const rec = (id: string, url: string, pk = PK_A) => JSON.stringify({ id, url, fnn_pubkey: pk });

type Page = { objects: unknown[]; last_cursor: string };
/** Serves get_cells pages in order PER LOCK (keyed by args) and records every params array. */
function fakeIndexer(pages: Page[] | Record<string, Page[]>) {
  const byLock: Record<string, Page[]> = Array.isArray(pages) ? { [LOCK.args]: pages } : pages;
  const calls: unknown[][] = [];
  const served: Record<string, number> = {};
  return {
    calls,
    requestor: {
      async request(method: string, params: unknown[]) {
        expect(method).toBe("get_cells");
        calls.push(params);
        if (params[3] === "0x") return { objects: [], last_cursor: "0x" }; // real node: forever empty
        const args = (params[0] as { script: { args: string } }).script.args;
        const n = (served[args] = (served[args] ?? 0) + 1);
        return byLock[args]?.[n - 1] ?? { objects: [], last_cursor: "0x" };
      },
    },
  };
}
const ONE = { locks: [LOCK] };

describe("registry data encoding", () => {
  it("encodes prefix + JSON with keys in fixed order, and decodes it back", () => {
    const hex = encodeRegistryData({ fnn_pubkey: PK_A, url: "https://a.example/", id: "provider-a" } as never);
    expect(hex.startsWith(REGISTRY_PREFIX_HEX)).toBe(true);
    const text = new TextDecoder().decode(ccc.bytesFrom(hex));
    expect(text).toBe(`MUCPROV1{"id":"provider-a","url":"https://a.example","fnn_pubkey":"${PK_A}"}`);
    expect(decodeRegistryData(hex)).toEqual({ id: "provider-a", url: "https://a.example", fnn_pubkey: PK_A });
  });

  it("refuses data over 512 bytes", () => {
    const url = "https://a.example/" + "x".repeat(MAX_REGISTRY_DATA_BYTES);
    expect(() => encodeRegistryData({ id: "a", url, fnn_pubkey: PK_A })).toThrow(/512-byte cap/);
    expect(decodeRegistryData(dataOf(rec("a", url)))).toBeNull();
  });

  it("refuses invalid ids, urls and pubkeys", () => {
    expect(() => encodeRegistryData({ id: "Bad_ID", url: "https://a", fnn_pubkey: PK_A })).toThrow();
    expect(() => encodeRegistryData({ id: "a".repeat(65), url: "https://a", fnn_pubkey: PK_A })).toThrow();
    expect(() => encodeRegistryData({ id: "a", url: "ftp://a", fnn_pubkey: PK_A })).toThrow();
    expect(() => encodeRegistryData({ id: "a", url: "https://a", fnn_pubkey: "04" + "aa".repeat(32) })).toThrow();
  });
});

describe("fetchRegistry", () => {
  it("parses valid entries with lock hash and block number, and stops on an empty '0x' page", async () => {
    const idx = fakeIndexer([
      { objects: [cellObj(dataOf(rec("provider-b", "http://b.example:8501", PK_B)), 20), cellObj(dataOf(rec("provider-a", "https://a.example")), 10)], last_cursor: "0x" + "c1".repeat(20) },
      { objects: [], last_cursor: "0x" },
    ]);
    const list = await fetchRegistry(idx, ONE);
    expect(list).toEqual([
      { id: "provider-b", url: "http://b.example:8501", fnn_pubkey: PK_B, lock_hash: LOCK_HASH, block_number: 20, out_point: expect.any(Object) },
      { id: "provider-a", url: "https://a.example", fnn_pubkey: PK_A, lock_hash: LOCK_HASH, block_number: 10, out_point: expect.any(Object) },
    ]);
    expect(idx.calls).toHaveLength(2);
    const [key, order, , after] = idx.calls[1]!;
    expect(order).toBe("desc");
    expect(after).toBe("0x" + "c1".repeat(20));
    expect(key).toMatchObject({
      script: LOCK,
      script_type: "lock",
      script_search_mode: "exact",
      filter: { output_data: "0x4d554350524f5631", output_data_filter_mode: "prefix" },
    });
    expect(idx.calls[0]).toHaveLength(3); // first page: no `after` at all
  });

  it("never passes a terminal '0x' cursor back as `after` (even on a non-empty page)", async () => {
    const idx = fakeIndexer([{ objects: [cellObj(dataOf(rec("a", "https://a.example")), 1)], last_cursor: "0x" }]);
    const list = await fetchRegistry(idx, ONE);
    expect(list.map((e) => e.id)).toEqual(["a"]);
    expect(idx.calls.some((p) => p[3] === "0x")).toBe(false);
    expect(idx.calls).toHaveLength(1);
  });

  it("an empty page terminates even if its cursor is not '0x'", async () => {
    const idx = fakeIndexer([
      { objects: [], last_cursor: "0x99" },
      { objects: [cellObj(dataOf(rec("never", "https://n.example")), 1)], last_cursor: "0x" },
    ]);
    expect(await fetchRegistry(idx, ONE)).toEqual([]);
    expect(idx.calls).toHaveLength(1);
  });

  it("skips malformed entries", async () => {
    const bad = [
      dataOf("{not json"),
      utf8hex("MUCPROV1") + "ff", // invalid UTF-8
      dataOf(JSON.stringify({ id: "x", url: "https://x" })), // missing pubkey
      dataOf(JSON.stringify({ id: 7, url: "https://x", fnn_pubkey: PK_A })), // wrong type
      dataOf(JSON.stringify({ id: "x", url: "https://x", fnn_pubkey: PK_A, extra: 1 })), // extra key
      dataOf(rec("x", "javascript:alert(1)")),
      dataOf(rec("x", "file:///etc/passwd")),
      dataOf(rec("x", "https://u:p@x.example")),
      dataOf(rec("UPPER", "https://x")),
      dataOf(rec("x".repeat(65), "https://x")),
      dataOf(rec("x", "https://x", "02" + "aa".repeat(31))), // 32-byte key
      dataOf(rec("x", "https://x", "04" + "aa".repeat(32))),
      dataOf("[1,2]"),
      utf8hex("MUCPROV2" + rec("x", "https://x")),
    ];
    const objs = bad.map((d) => cellObj(d, 5));
    objs.push(cellObj(dataOf(rec("typed", "https://t.example")), 5, { type: LOCK })); // has a type script
    objs.push(cellObj(dataOf(rec("badlock", "https://t.example")), 5, { lock: { code_hash: "0x12", hash_type: "nope", args: "0x" } }));
    objs.push(cellObj(dataOf(rec("good", "https://g.example")), 5));
    const list = await fetchRegistry(fakeIndexer([{ objects: objs, last_cursor: "0x01" }, { objects: [], last_cursor: "0x" }]), ONE);
    expect(list.map((e) => e.id)).toEqual(["good"]);
  });

  it("the newest block wins on a duplicate id, whatever the page order", async () => {
    const idx = fakeIndexer([
      { objects: [cellObj(dataOf(rec("a", "https://old.example")), 100)], last_cursor: "0x01" },
      { objects: [cellObj(dataOf(rec("a", "https://newest.example")), 300), cellObj(dataOf(rec("a", "https://mid.example")), 200)], last_cursor: "0x02" },
      { objects: [], last_cursor: "0x" },
    ]);
    const list = await fetchRegistry(idx, ONE);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ url: "https://newest.example", block_number: 300 });
  });

  it("reads at most 10 pages", async () => {
    const pages = Array.from({ length: 25 }, (_, i) => ({
      objects: [cellObj(dataOf(rec(`p${i}`, `https://p${i}.example`)), 1000 - i)],
      last_cursor: `0x${(i + 1).toString(16).padStart(2, "0")}`,
    }));
    const idx = fakeIndexer(pages);
    const list = await fetchRegistry(idx, ONE);
    expect(idx.calls).toHaveLength(MAX_REGISTRY_PAGES);
    expect(list).toHaveLength(MAX_REGISTRY_PAGES);
  });

  it("runs one exact-lock search per configured lock and merges them (newest wins across locks)", async () => {
    const LOCK2 = { ...LOCK, args: "0x" + "c8".repeat(20) };
    const LOCK2_HASH = ccc.Script.from({ codeHash: LOCK2.code_hash, hashType: "type", args: LOCK2.args }).hash();
    const idx = fakeIndexer({
      [LOCK.args]: [{ objects: [cellObj(dataOf(rec("a", "https://a-old.example")), 10)], last_cursor: "0x01" }, { objects: [], last_cursor: "0x" }],
      [LOCK2.args]: [
        { objects: [cellObj(dataOf(rec("a", "https://a-new.example")), 50, { lock: LOCK2 }), cellObj(dataOf(rec("b", "https://b.example", PK_B)), 40, { lock: LOCK2 })], last_cursor: "0x02" },
        { objects: [], last_cursor: "0x" },
      ],
    });
    const list = await fetchRegistry(idx, { locks: [LOCK, LOCK2] });
    expect(list.map((e) => [e.id, e.url, e.lock_hash])).toEqual([
      ["a", "https://a-new.example", LOCK2_HASH],
      ["b", "https://b.example", LOCK2_HASH],
    ]);
    const searched = idx.calls.map((p) => (p[0] as { script: { args: string }; script_search_mode: string }));
    expect(new Set(searched.map((k) => k.script.args))).toEqual(new Set([LOCK.args, LOCK2.args]));
    expect(searched.every((k) => k.script_search_mode === "exact")).toBe(true);
  });

  it("skips a cell whose lock is not the lock that was searched", async () => {
    const other = { ...LOCK, args: "0x" + "99".repeat(20) };
    const idx = fakeIndexer([{ objects: [cellObj(dataOf(rec("sneaky", "https://s.example")), 9, { lock: other }), cellObj(dataOf(rec("ok", "https://o.example")), 8)], last_cursor: "0x01" }]);
    expect((await fetchRegistry(idx, ONE)).map((e) => e.id)).toEqual(["ok"]);
  });

  it("with no configured locks, returns nothing and makes no query", async () => {
    const idx = fakeIndexer([]);
    expect(await fetchRegistry(idx, { locks: [] })).toEqual([]);
    expect(idx.calls).toHaveLength(0);
  });

  it("throws on an indexer error or a malformed answer (so the caller falls back)", async () => {
    await expect(fetchRegistry({ requestor: { request: async () => { throw new Error("Indexer request timeout"); } } }, ONE)).rejects.toThrow(/timeout/);
    await expect(fetchRegistry({ requestor: { request: async () => ({ nope: 1 }) } }, ONE)).rejects.toThrow(/malformed/);
  });
});

describe("registry url SSRF guard", () => {
  const noDns = async () => { throw new Error("no DNS in tests"); };
  it("classifies addresses", () => {
    for (const a of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"]) expect(classifyAddress(a)).toBe("loopback");
    for (const a of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.68.134", "169.254.169.254", "100.115.197.42", "0.0.0.0", "fe80::1", "fd00::1", "::", "::ffff:10.0.0.1", "224.0.0.1"]) {
      expect(classifyAddress(a), a).toBe("private");
    }
    for (const a of ["1.1.1.1", "172.32.0.1", "2606:4700::1111"]) expect(classifyAddress(a)).toBe("public");
    // IPv4-compatible IPv6 (::/96, deprecated) never counts as public
    for (const a of ["::8.8.8.8", "::808:808", "::10.0.0.1"]) expect(classifyAddress(a), a).toBe("private");
    // hex-written IPv4-mapped addresses classify like the IPv4 address they map
    expect(classifyAddress("::ffff:7f00:1")).toBe("loopback");
    expect(classifyAddress("::FFFF:a00:1")).toBe("private");
    expect(classifyAddress("::ffff:808:808")).toBe("public");
  });

  it("refuses loopback, private and link-local hosts when loopback is not allowed", async () => {
    const opts = { allowLoopback: false, lookup: noDns };
    for (const url of ["http://127.0.0.1:8500", "http://localhost:8500", "http://[::1]:8500", "http://192.168.68.134:9990", "http://169.254.169.254/latest", "http://10.0.0.5", "http://[fe80::1]/"]) {
      expect(await isFetchableRegistryUrl(url, opts), url).toBe(false);
    }
    expect(await isFetchableRegistryUrl("http://[::ffff:7f00:1]:8500", opts)).toBe(false);
    expect(await isFetchableRegistryUrl("http://1.1.1.1:8500", opts)).toBe(true);
  });

  it("allows loopback only with allowLoopback, never private", async () => {
    const opts = { allowLoopback: true, lookup: noDns };
    expect(await isFetchableRegistryUrl("http://127.0.0.1:8500", opts)).toBe(true);
    expect(await isFetchableRegistryUrl("http://localhost:8500", opts)).toBe(true);
    expect(await isFetchableRegistryUrl("http://192.168.1.1", opts)).toBe(false);
  });

  it("checks every address a hostname resolves to, and refuses on a DNS failure", async () => {
    const opts = (addrs: string[]) => ({ allowLoopback: false, lookup: async () => addrs });
    expect(await isFetchableRegistryUrl("https://ok.example", opts(["1.1.1.1"]))).toBe(true);
    expect(await isFetchableRegistryUrl("https://rebind.example", opts(["1.1.1.1", "10.0.0.1"]))).toBe(false);
    expect(await isFetchableRegistryUrl("https://none.example", opts([]))).toBe(false);
    expect(await isFetchableRegistryUrl("https://x.example", { allowLoopback: false, lookup: noDns })).toBe(false);
    expect(await isFetchableRegistryUrl("ftp://1.1.1.1", opts([]))).toBe(false);
  });
});

// --- RegistryDirectory against real local /info servers ---------------------------------------

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.closeAllConnections(), s.close();
});
async function serveInfo(info: unknown): Promise<string> {
  const s = createServer((_q, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(info)); });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const entry = (id: string, url: string, fnn_pubkey: string, block = 1): RegistryEntry => ({
  id, url, fnn_pubkey, lock_hash: LOCK_HASH, block_number: block, out_point: { tx_hash: "0x" + "00".repeat(32), index: "0x0" },
});
const FALLBACK: ProviderEntry[] = [{ url: "http://fallback", online: false }];
const fallback: ProviderSource = { list: async () => FALLBACK };
const NO_RPC = { requestor: { request: async () => { throw new Error("unused"); } } };

describe("RegistryDirectory", () => {
  it("lists registry providers via /info and drops one whose /info pubkey differs", async () => {
    const a = await serveInfo({ id: "provider-a", fnn_pubkey: PK_A });
    const b = await serveInfo({ id: "provider-b", fnn_pubkey: PK_A }); // claims A's key, registry says B
    const dir = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: true,
      fetchRegistry: async () => [entry("provider-a", a, PK_A, 5), entry("provider-b", b, PK_B, 6)],
    });
    const list = await dir.list();
    expect(list).toEqual([
      { id: "provider-a", fnn_pubkey: PK_A, url: a, online: true, registry: { id: "provider-a", lock_hash: LOCK_HASH, block_number: 5 } },
    ]);
  });

  it("refuses loopback registry urls without REGISTRY_ALLOW_LOOPBACK (nothing is fetched)", async () => {
    let hits = 0;
    const s = createServer((_q, res) => { hits++; res.end("{}"); });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const dir = new RegistryDirectory(NO_RPC, fallback, { allowLoopback: false, fetchRegistry: async () => [entry("a", url, PK_A)] });
    expect(await dir.list()).toBe(FALLBACK); // nothing usable left: providers.json answers
    expect(hits).toBe(0);
  });

  it("falls back to providers.json when the registry read fails, and caches for 60 s", async () => {
    let t = 0;
    let reads = 0;
    const dir = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: true,
      now: () => t,
      fetchRegistry: async () => { reads++; throw new Error("Indexer request timeout"); },
    });
    expect(await dir.list()).toBe(FALLBACK);
    t = REGISTRY_CACHE_MS - 1;
    await dir.list();
    expect(reads).toBe(1);
    t = REGISTRY_CACHE_MS;
    await dir.list();
    expect(reads).toBe(2);
  });

  it("falls back to providers.json, with one log line, when the registry has no usable entry", async () => {
    const logs: string[] = [];
    const empty = new RegistryDirectory(NO_RPC, fallback, { allowLoopback: true, log: (l) => logs.push(l), fetchRegistry: async () => [] });
    expect(await empty.list()).toBe(FALLBACK);
    expect(await empty.list()).toBe(FALLBACK);
    expect(logs).toEqual([expect.stringMatching(/no usable registry entries.*0 registered/)]);

    const impostor = await serveInfo({ fnn_pubkey: PK_B }); // every entry dropped by the pubkey check
    const logs2: string[] = [];
    const dropped = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: true, log: (l) => logs2.push(l), fetchRegistry: async () => [entry("a", impostor, PK_A)],
    });
    expect(await dropped.list()).toBe(FALLBACK);
    expect(logs2).toEqual([expect.stringMatching(/no usable registry entries.*1 registered/)]);
  });

  it("a hanging registry read falls back within the deadline", async () => {
    const dir = new RegistryDirectory(
      { requestor: { request: () => new Promise(() => {}) } }, // indexer never answers
      fallback,
      { allowLoopback: true, locks: [LOCK], deadlineMs: 150 },
    );
    const t0 = Date.now();
    expect(await dir.list()).toBe(FALLBACK);
    expect(Date.now() - t0).toBeLessThan(1000);
    // the DNS pre-check is inside the same deadline
    const slowDns = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: false, deadlineMs: 150, lookup: () => new Promise(() => {}),
      fetchRegistry: async () => [entry("a", "https://slow.example", PK_A)],
    });
    const t1 = Date.now();
    expect(await slowDns.list()).toBe(FALLBACK);
    expect(Date.now() - t1).toBeLessThan(1000);
  });

  it("serves the last good list while ONE background refresh runs (stale-while-revalidate)", async () => {
    const url = await serveInfo({ fnn_pubkey: PK_A });
    let t = 0;
    let reads = 0;
    let release: (() => void) | undefined;
    const dir = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: true,
      now: () => t,
      fetchRegistry: async () => {
        reads++;
        if (reads > 1) await new Promise<void>((r) => (release = r)); // the refresh hangs until released
        return [entry("a", url, PK_A, reads)];
      },
    });
    expect((await dir.list())[0]).toMatchObject({ url, online: true, registry: { block_number: 1 } });
    t = REGISTRY_CACHE_MS + 1;
    const t0 = Date.now();
    const a = await dir.list();
    const b = await dir.list();
    expect(Date.now() - t0).toBeLessThan(500); // not waiting for the hung refresh
    expect(a[0]).toMatchObject({ registry: { block_number: 1 } });
    expect(b[0]).toMatchObject({ registry: { block_number: 1 } });
    expect(reads).toBe(2); // single-flight: one background refresh for both calls
    release!();
    await new Promise((r) => setTimeout(r, 20));
    expect((await dir.list())[0]).toMatchObject({ registry: { block_number: 2 } });
    expect(reads).toBe(2);
  });

  it("keeps the last good list when a background refresh fails or hangs past the deadline", async () => {
    const url = await serveInfo({ fnn_pubkey: PK_A });
    for (const mode of ["fail", "hang"] as const) {
      let t = 0;
      let reads = 0;
      const logs: string[] = [];
      const dir = new RegistryDirectory(NO_RPC, fallback, {
        allowLoopback: true,
        now: () => t,
        deadlineMs: 100,
        log: (l) => logs.push(l),
        fetchRegistry: async () => {
          reads++;
          if (reads === 1) return [entry("a", url, PK_A, 1)];
          if (mode === "fail") throw new Error("Indexer request timeout");
          return new Promise<never>(() => {});
        },
      });
      expect((await dir.list())[0]).toMatchObject({ url, registry: { block_number: 1 } });
      t = REGISTRY_CACHE_MS + 1;
      await dir.list(); // starts the background refresh
      await new Promise((r) => setTimeout(r, 200)); // past the deadline
      expect(logs.some((l) => /registry read failed/.test(l)), mode).toBe(true);
      const after = await dir.list();
      expect(after, mode).not.toBe(FALLBACK);
      expect(after[0], mode).toMatchObject({ url, registry: { block_number: 1 } });
      expect(reads, mode).toBe(2); // failure time recorded: no immediate retry
      t = 2 * REGISTRY_CACHE_MS + 2;
      await dir.list();
      expect(reads, mode).toBe(3); // retried after the normal interval
    }
  });

  it("polls at most 20 entries", async () => {
    const many = Array.from({ length: 30 }, (_, i) => entry(`p${i}`, `http://127.0.0.1:9/p${i}`, PK_A, 100 - i));
    const dir = new RegistryDirectory(NO_RPC, fallback, { allowLoopback: true, fetchRegistry: async () => many, timeoutMs: 200 });
    const list = await dir.list();
    expect(list).toHaveLength(MAX_REGISTRY_ENTRIES);
    expect(list.every((p) => p.online === false)).toBe(true);
  });
});

describe("RegistryDirectory connect-time pin", () => {
  async function counting(): Promise<{ url: string; port: number; hits: () => number }> {
    let n = 0;
    const s = createServer((_q, res) => { n++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ fnn_pubkey: PK_A })); });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as AddressInfo).port;
    return { url: `http://127.0.0.1:${port}`, port, hits: () => n };
  }

  it("positive control: a name pinned to an allowed address is fetched through the dispatcher", async () => {
    const srv = await counting();
    const url = `http://registry-rebind.test:${srv.port}`;
    const dir = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: true,
      lookup: async () => ["127.0.0.1"],
      fetchRegistry: async () => [entry("a", url, PK_A)],
    });
    const list = await dir.list();
    expect(list).toMatchObject([{ url, online: true }]);
    expect(srv.hits()).toBe(1);
  });

  it("refuses a name that rebinds to a non-public address at connect time, though the pre-check passed", async () => {
    const srv = await counting();
    const url = `http://registry-rebind.test:${srv.port}`;
    const answers: string[][] = [];
    let calls = 0;
    const lookup = async () => {
      const a = calls++ === 0 ? ["1.1.1.1"] : ["127.0.0.1"]; // public for the check, loopback for the connect
      answers.push(a);
      return a;
    };
    const dir = new RegistryDirectory(NO_RPC, fallback, {
      allowLoopback: false,
      lookup,
      fetchRegistry: async () => [entry("a", url, PK_A)],
    });
    const list = await dir.list();
    expect(answers[0]).toEqual(["1.1.1.1"]); // pre-check saw a public address and let it through
    expect(calls).toBeGreaterThanOrEqual(2); // the connect resolved again, through the pin
    expect(list).toMatchObject([{ url, online: false }]);
    expect(srv.hits()).toBe(0);
  });

  it("refuses a 302 redirect to an internal url", async () => {
    const internal = await counting();
    const s = createServer((_q, res) => { res.statusCode = 302; res.setHeader("location", `${internal.url}/info`); res.end(); });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const dir = new RegistryDirectory(NO_RPC, fallback, { allowLoopback: true, fetchRegistry: async () => [entry("a", url, PK_A)] });
    expect(await dir.list()).toMatchObject([{ url, online: false }]);
    expect(internal.hits()).toBe(0);
  });
});

describe("config", () => {
  const base = { FAUCET_PRIVKEY: "11".repeat(32) };
  const L1 = `${LOCK.code_hash}:type:${LOCK.args}`;
  const L2 = `${LOCK.code_hash}:type:0x${"c8".repeat(20)}`;

  it("REGISTRY and REGISTRY_ALLOW_LOOPBACK are off unless exactly 1", () => {
    expect(loadConfig(base)).toMatchObject({ registry: false, registryAllowLoopback: false, registryLocks: [] });
    expect(loadConfig({ ...base, REGISTRY: "1", REGISTRY_ALLOW_LOOPBACK: "1", REGISTRY_LOCKS: L1 })).toMatchObject({ registry: true, registryAllowLoopback: true });
    expect(loadConfig({ ...base, REGISTRY: "true" })).toMatchObject({ registry: false });
  });

  it("REGISTRY_LOCKS parses full lock scripts, trims, lowercases and dedupes", () => {
    const cfg = loadConfig({ ...base, REGISTRY: "1", REGISTRY_LOCKS: ` ${L1.toUpperCase().replace("0X", "0x").replace(":TYPE:", ":type:")} , ${L2},${L1}` });
    expect(cfg.registryLocks).toEqual([LOCK, { ...LOCK, args: "0x" + "c8".repeat(20) }]);
  });

  it("REGISTRY=1 needs REGISTRY_LOCKS; malformed or more than 20 locks are refused", () => {
    expect(() => loadConfig({ ...base, REGISTRY: "1" })).toThrow(/REGISTRY_LOCKS/);
    for (const bad of [
      "0x12:type:0x",
      `${LOCK.code_hash}:typo:${LOCK.args}`,
      `${LOCK.code_hash}:type:0x123`,
      `${LOCK.code_hash}:type`,
      `${LOCK.code_hash}:type:${LOCK.args}:extra`,
      `${LOCK.code_hash}:type:0x${"00".repeat(257)}`,
    ]) expect(() => loadConfig({ ...base, REGISTRY: "1", REGISTRY_LOCKS: bad }), bad).toThrow(/REGISTRY_LOCKS/);
    const many = Array.from({ length: MAX_REGISTRY_LOCKS + 1 }, (_, i) => `${LOCK.code_hash}:type:0x${i.toString(16).padStart(40, "0")}`).join(",");
    expect(() => loadConfig({ ...base, REGISTRY: "1", REGISTRY_LOCKS: many })).toThrow(/at most 20/);
  });
});

// --- registration tx (CCC building, fake chain, nothing broadcast) -----------------------------

describe("buildRegistrationTx", () => {
  const record = { id: "provider-a", url: "https://mucelent-a.example", fnn_pubkey: PK_A };

  async function setup() {
    const client = new FakeChainClient();
    const signer = new ccc.SignerCkbPrivateKey(client, DUMMY_KEY);
    const lock = (await signer.getRecommendedAddressObj()).script;
    client.fund(lock, [ccc.fixedPointFrom(1000)]);
    return { client, signer, lock };
  }

  it("creates one type-less MUCPROV1 cell sized by CCC's occupiedSize, fee guard passes", async () => {
    const { signer, lock } = await setup();
    const r = await buildRegistrationTx(signer, record);
    const data = encodeRegistryData(record);
    const dataLen = (data.length - 2) / 2;
    expect(r.signed.outputs[0]!.type).toBeUndefined();
    expect(r.signed.outputs[0]!.lock.eq(lock)).toBe(true);
    expect(r.signed.outputsData[0]).toBe(data);
    // 8 capacity + 53 secp lock + data
    expect(r.capacity).toBe(ccc.fixedPointFrom(8 + 53 + dataLen));
    expect(r.replaced).toEqual([]);
    expect(r.fee).toBeGreaterThan(0n);
    expect(r.fee).toBeLessThan(1_000_000n);
  });

  it("consumes the signer's existing cell for the same id, not other ids", async () => {
    const { client, signer, lock } = await setup();
    const add = (rec: typeof record) => {
      const src = ccc.Transaction.from({
        inputs: [{ previousOutput: { txHash: "0x" + "cd".repeat(32), index: client.txs.size } }],
        outputs: [{ capacity: ccc.fixedPointFrom(200), lock }],
        outputsData: [encodeRegistryData(rec)],
      });
      client.txs.set(src.hash(), src);
      const cell = ccc.Cell.from({ outPoint: { txHash: src.hash(), index: 0 }, cellOutput: src.outputs[0]!, outputData: src.outputsData[0]! });
      client.live.push(cell);
      return cell;
    };
    const same = add(record);
    const other = add({ ...record, id: "provider-z" });
    const r = await buildRegistrationTx(signer, { ...record, url: "https://moved.example" });
    const ins = r.signed.inputs.map((i) => i.previousOutput);
    expect(ins.some((op) => op.eq(same.outPoint))).toBe(true);
    expect(ins.some((op) => op.eq(other.outPoint))).toBe(false);
    expect(r.replaced.map((o) => o.toHex())).toEqual([same.outPoint.toHex()]);
    // The guard accepts that data-carrying input only because it is listed as replaced.
    const moved = encodeRegistryData({ ...record, url: "https://moved.example" });
    await expect(checkRegistrationTx(r.signed, client, lock, record.id, moved, r.capacity, [])).rejects.toThrow(/not a replaced registry cell/);
  });

  it("refuses a replaced input whose PROVEN data is not a MUCPROV1 cell with the same id (lying indexer)", async () => {
    const { client, signer, lock } = await setup();
    // A source tx with an unrelated data cell of the signer's ...
    const src = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: "0x" + "ef".repeat(32), index: 0 } }],
      outputs: [{ capacity: ccc.fixedPointFrom(300), lock }],
      outputsData: ["0xdeadbeef"],
    });
    client.txs.set(src.hash(), src);
    // ... which the indexer labels as this provider's registry cell.
    client.live.push(ccc.Cell.from({ outPoint: { txHash: src.hash(), index: 0 }, cellOutput: src.outputs[0]!, outputData: encodeRegistryData(record) }));
    await expect(buildRegistrationTx(signer, record)).rejects.toThrow(/not a MUCPROV1 cell for provider-a/);

    // The same for a proven registry cell of ANOTHER id, mislabelled as this id.
    const c2 = new FakeChainClient();
    const s2 = new ccc.SignerCkbPrivateKey(c2, DUMMY_KEY);
    c2.fund(lock, [ccc.fixedPointFrom(1000)]);
    const src2 = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: "0x" + "ee".repeat(32), index: 0 } }],
      outputs: [{ capacity: ccc.fixedPointFrom(200), lock }],
      outputsData: [encodeRegistryData({ ...record, id: "provider-z" })],
    });
    c2.txs.set(src2.hash(), src2);
    c2.live.push(ccc.Cell.from({ outPoint: { txHash: src2.hash(), index: 0 }, cellOutput: src2.outputs[0]!, outputData: encodeRegistryData(record) }));
    await expect(buildRegistrationTx(s2, record)).rejects.toThrow(/not a MUCPROV1 cell for provider-a/);
  });

  it("the guard refuses a lying node and a wrong registry output", async () => {
    const { client, signer, lock } = await setup();
    const r = await buildRegistrationTx(signer, record);
    const data = encodeRegistryData(record);
    client.lie = (tx) => ccc.Transaction.from({ ...tx, outputs: tx.outputs.map((o) => ({ ...o, capacity: o.capacity * 2n })) });
    await expect(checkRegistrationTx(r.signed, client, lock, record.id, data, r.capacity, [])).rejects.toThrow(/could not be proven/);
    client.lie = undefined;
    await expect(checkRegistrationTx(r.signed, client, lock, record.id, data, r.capacity + 1n, [])).rejects.toThrow(/registry output/);
  });
});

describe("registrationUrl (M-5)", () => {
  const lookup = async (host: string) => (host === "a.example.com" ? ["203.0.113.10"] : host === "internal.example" ? ["10.0.0.5"] : []);
  it("registers the provider's own public_url when /info gives one", async () => {
    expect(await registrationUrl({ public_url: "https://a.example.com/" }, "http://127.0.0.1:8500", lookup))
      .toBe("https://a.example.com");
  });
  it("falls back to --provider-url only when it is itself https and public", async () => {
    expect(await registrationUrl({}, "https://a.example.com", lookup)).toBe("https://a.example.com");
  });
  it("refuses loopback, private, plain-http or unresolvable urls with a plain message", async () => {
    for (const [info, arg] of [
      [{ public_url: "http://127.0.0.1:8500" }, "http://127.0.0.1:8500"],
      [{}, "http://127.0.0.1:8500"],
      [{ public_url: "http://a.example.com" }, "http://127.0.0.1:8500"],
      [{ public_url: "https://internal.example" }, "http://127.0.0.1:8500"],
      [{ public_url: "https://localhost" }, "http://127.0.0.1:8500"],
      [{ public_url: "https://nowhere.example" }, "http://127.0.0.1:8500"],
    ] as const) {
      await expect(registrationUrl(info, arg, lookup)).rejects.toThrow(/https URL on a public host/);
    }
  });
});
