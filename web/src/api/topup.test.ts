import { describe, expect, it, vi } from "vitest";
import { FAUCET_URL, requestTopup } from "./topup";

const ADDR = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq29xwy70hw2p79nmh5j5mn8xjyna7g2nxq0tplw6";
const PUB = "02" + "aa".repeat(32);
const HASH = "0x" + "ab".repeat(32);

function reply(status: number, body: unknown) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
}

describe("requestTopup", () => {
  it("POSTs {address, nodePubkey} as JSON to the same-origin route", async () => {
    const f = reply(200, { txHash: HASH });
    expect(await requestTopup(ADDR, PUB, { fetch: f as unknown as typeof fetch })).toEqual({ ok: true, txHash: HASH });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/topup");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ address: ADDR, nodePubkey: PUB });
  });

  it("429 is the limit, with the server's https faucet link", async () => {
    const f = reply(429, { reason: "node_limit", faucetUrl: "https://faucet.nervos.org/" });
    expect(await requestTopup(ADDR, PUB, { fetch: f as unknown as typeof fetch }))
      .toEqual({ ok: false, kind: "limit", faucetUrl: "https://faucet.nervos.org/" });
  });

  it("never trusts a non-https faucet link", async () => {
    for (const faucetUrl of ["javascript:alert(1)", "http://evil.example", 7, undefined]) {
      const f = reply(429, { reason: "ip_limit", faucetUrl });
      expect(await requestTopup(ADDR, PUB, { fetch: f as unknown as typeof fetch }))
        .toEqual({ ok: false, kind: "limit", faucetUrl: FAUCET_URL });
    }
  });

  it("502 topup_uncertain is uncertain; other 502s and errors are unavailable", async () => {
    const u = reply(502, { reason: "topup_uncertain", faucetUrl: FAUCET_URL });
    expect(await requestTopup(ADDR, PUB, { fetch: u as unknown as typeof fetch })).toMatchObject({ kind: "uncertain" });
    for (const f of [reply(502, "<html>bad gateway</html>"), reply(503, { reason: "faucet_unavailable" }), reply(400, { reason: "invalid_address" })]) {
      expect(await requestTopup(ADDR, PUB, { fetch: f as unknown as typeof fetch })).toMatchObject({ ok: false, kind: "unavailable" });
    }
    const thrown = vi.fn(async () => { throw new TypeError("offline"); });
    expect(await requestTopup(ADDR, PUB, { fetch: thrown as unknown as typeof fetch })).toMatchObject({ kind: "unavailable" });
  });

  it("a 200 without a valid tx hash is uncertain (it may have been sent)", async () => {
    const f = reply(200, { txHash: "nope" });
    expect(await requestTopup(ADDR, PUB, { fetch: f as unknown as typeof fetch })).toMatchObject({ ok: false, kind: "uncertain" });
  });
});
