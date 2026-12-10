import { describe, expect, it } from "vitest";
import { clientIp, rateLimitKey } from "../src/ip.js";

describe("clientIp", () => {
  it("trusts CF-Connecting-IP from a loopback peer (cloudflared is local)", () => {
    expect(clientIp("127.0.0.1", "203.0.113.7")).toBe("203.0.113.7");
    expect(clientIp("::1", "2001:db8::1")).toBe("2001:db8::1");
    expect(clientIp("::ffff:127.0.0.1", "203.0.113.7")).toBe("203.0.113.7");
  });

  it("ignores CF-Connecting-IP from a non-loopback peer", () => {
    expect(clientIp("10.0.0.5", "203.0.113.7")).toBe("10.0.0.5");
    expect(clientIp("198.51.100.2", "127.0.0.1")).toBe("198.51.100.2");
  });

  it("falls back to the socket address when the header is absent or not an IP", () => {
    expect(clientIp("127.0.0.1", undefined)).toBe("127.0.0.1");
    expect(clientIp("127.0.0.1", "not-an-ip")).toBe("127.0.0.1");
  });

  it("reports an unknown peer as a fixed bucket rather than throwing", () => {
    expect(clientIp(undefined, "203.0.113.7")).toBe("unknown");
  });
});

describe("rateLimitKey", () => {
  it("keeps IPv4 addresses whole", () => {
    expect(rateLimitKey("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });
  it("buckets IPv6 by /48, since one VPS or home delegation often holds a whole /48", () => {
    expect(rateLimitKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1::/48");
    expect(rateLimitKey("2001:db8:1:ffff::9")).toBe("2001:db8:1::/48");
    expect(rateLimitKey("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1::/48");
    expect(rateLimitKey("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(rateLimitKey("::1")).toBe("0:0:0::/48");
  });
  it("passes non-IP values through", () => {
    expect(rateLimitKey("unknown")).toBe("unknown");
  });
});
