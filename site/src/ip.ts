import { isIP } from "node:net";

function isLoopback(addr: string): boolean {
  const v4 = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return v4.startsWith("127.") || addr === "::1";
}

/**
 * The client address used for rate limits. CF-Connecting-IP is trusted only when the TCP
 * peer is loopback, because cloudflared runs on this host; any other peer could set it.
 */
export function clientIp(remote: string | undefined, cfConnectingIp: string | undefined): string {
  if (!remote) return "unknown";
  const header = cfConnectingIp?.trim();
  if (isLoopback(remote) && header && isIP(header)) return header;
  return remote;
}

/**
 * The key a client's address is counted under. IPv4 is kept whole; IPv6 is reduced to its
 * /48, because one VPS or home delegation often holds a whole /48 (65,536 /64s) and could
 * otherwise rotate through it to dodge the per-IP limit.
 */
export function rateLimitKey(ip: string): string {
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) return ip.slice(7);
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = ip.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = ip.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/48`;
}
