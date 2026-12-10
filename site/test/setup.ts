import net from "node:net";

// Tests must never touch a real chain. CCC's default testnet client speaks WebSocket (via
// `ws`) as well as fetch, so guard at the socket layer: any TCP connect to a non-loopback
// host throws, whichever library opened it.
// "registry-rebind.test": the .test TLD never resolves in public DNS (RFC 6761), so it can only
// reach anything through a lookup a test injects (the registry's connect-time pin tests).
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "registry-rebind.test", undefined, ""]);
const realConnect = net.Socket.prototype.connect;

function hostOf(args: unknown[]): string | undefined {
  let first = args[0];
  if (Array.isArray(first)) first = first[0]; // net.connect passes normalized [options, cb]
  if (first && typeof first === "object") {
    const o = first as { host?: string; path?: string };
    return o.path ? "localhost" : o.host;
  }
  if (typeof first === "string") return "localhost"; // unix socket path
  return typeof args[1] === "string" ? args[1] : undefined;
}

net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const host = hostOf(args);
  if (!LOOPBACK.has(host)) throw new Error(`network disabled in tests: ${host}`);
  return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;
