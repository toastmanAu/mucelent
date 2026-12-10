import { ccc } from "@ckb-ccc/core";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientIp, rateLimitKey } from "./ip.js";
import type { LimitStore } from "./limits.js";
import type { ProviderSource } from "./providers.js";
import {
  FAUCET_URL,
  Mutex,
  PreBroadcastError,
  UncertainBroadcastError, normalizeNodePubkey, parseTestnetAddress, type Faucet } from "./topup.js";

export const MAX_BODY_BYTES = 2048;

/**
 * Content-Security-Policy for a page that runs a wallet. fiber-js is wasm in workers, hence
 * 'wasm-unsafe-eval' and blob: workers. connect-src allows any https/wss (providers, Fiber
 * peers, CKB RPC) and loopback http (a bring-your-own node's RPC, local providers).
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:*",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export interface AppDeps {
  faucet: Faucet;
  limits: LimitStore;
  providers: ProviderSource;
  /** Used only to parse addresses (testnet prefix); no RPC is made for a valid address. */
  client: ccc.Client;
  webDist: string;
  log?: (line: string) => void;
  /** Strings scrubbed from every log line (the faucet key). */
  secrets?: string[];
  now?: () => number;
}

function truncateAddress(addr: string): string {
  return addr.length > 20 ? `${addr.slice(0, 12)}…${addr.slice(-6)}` : addr;
}

function peerAddress(c: Parameters<typeof getConnInfo>[0]): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

export function createApp(deps: AppDeps): Hono {
  const now = deps.now ?? Date.now;
  const mutex = new Mutex();
  const scrub = (s: string) =>
    (deps.secrets ?? [])
      .flatMap((k) => [k, k.replace(/^0x/i, "")])
      .filter((k) => k.length >= 16)
      .reduce((acc, k) => acc.split(k).join("[redacted]"), s);
  const log = (line: string) => (deps.log ?? console.log)(scrub(`${new Date(now()).toISOString()} ${line}`));

  const app = new Hono();

  // fiber-js runs as wasm in a worker and needs SharedArrayBuffer: cross-origin isolation.
  app.use("*", async (c, next) => {
    await next();
    c.res.headers.set("Cross-Origin-Opener-Policy", "same-origin");
    c.res.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  });

  app.onError((err, c) => {
    log(`unhandled error: ${err.message}`);
    return c.json({ reason: "internal_error" }, 500);
  });

  app.get("/api/providers", async (c) => c.json(await deps.providers.list()));

  app.post(
    "/api/topup",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ reason: "body_too_large" }, 413) }),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ reason: "invalid_json" }, 400);
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ reason: "invalid_body" }, 400);
      }
      const { address, nodePubkey } = body as Record<string, unknown>;
      const pubkey = normalizeNodePubkey(nodePubkey);
      if (!pubkey) return c.json({ reason: "invalid_node_pubkey" }, 400);
      const lock = await parseTestnetAddress(address, deps.client);
      if (!lock) return c.json({ reason: "invalid_address" }, 400);
      const shortAddr = truncateAddress(address as string);

      const ip = rateLimitKey(clientIp(peerAddress(c), c.req.header("cf-connecting-ip")));
      const reservation = deps.limits.reserve(pubkey, lock.hash(), ip, now());
      if (!reservation.ok) return c.json({ reason: reservation.reason, faucetUrl: FAUCET_URL }, 429);

      let txHash: ccc.Hex;
      try {
        txHash = await mutex.run(() => deps.faucet.send(lock));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof PreBroadcastError) {
          deps.limits.release(reservation.id);
          log(`topup ${shortAddr} failed before broadcast: ${msg}`);
          return c.json({ reason: "faucet_unavailable", faucetUrl: FAUCET_URL }, 503);
        }
        // Possibly broadcast (e.g. a timeout after the node accepted it): keep the
        // reservation so this node and IP cannot draw a second payout.
        log(`topup ${shortAddr} send outcome unknown, reservation kept: ${msg}`);
        if (e instanceof UncertainBroadcastError) {
          log(`topup ${shortAddr} signed tx ${e.signedHash}`);
          return c.json({ reason: "topup_uncertain", faucetUrl: FAUCET_URL, txHash: e.signedHash }, 502);
        }
        return c.json({ reason: "topup_uncertain", faucetUrl: FAUCET_URL }, 502);
      }
      // The tx is out: from here the listener always gets its hash. A failure to record it
      // leaves the reservation in place, which still counts against the limits.
      try {
        deps.limits.confirm(reservation.id, txHash);
      } catch (e) {
        log(`topup ${shortAddr} tx ${txHash} confirm failed, reservation kept: ${e instanceof Error ? e.message : String(e)}`);
      }
      log(`topup ${shortAddr} tx ${txHash}`);
      return c.json({ txHash });
    },
  );

  app.all("/api/*", (c) => c.json({ reason: "not_found" }, 404));

  app.get("/*", serveStatic({ root: deps.webDist }));
  app.notFound((c) => c.text("Not Found", 404));

  return app;
}
