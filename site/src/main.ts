import { ccc } from "@ckb-ccc/core";
import { serve } from "@hono/node-server";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { LimitStore } from "./limits.js";
import { ProviderDirectory, loadProviderUrls } from "./providers.js";
import { RegistryDirectory } from "./registry.js";
import { createApp } from "./server.js";
import { createFaucet } from "./topup.js";

function fail(message: string): never {
  console.error(`mucelent-site: ${message}`);
  process.exit(1);
}

let cfg: Config;
try {
  cfg = loadConfig(process.env);
} catch (e) {
  fail(e instanceof ConfigError ? e.message : "invalid configuration");
}

// With CKB_RPC_URL set, use ONLY that node: a bare `url` would keep CCC's public fallbacks.
const client = cfg.rpcUrl
  ? new ccc.ClientPublicTestnet({ url: cfg.rpcUrl, fallbacks: [] })
  : new ccc.ClientPublicTestnet();

let signer: ccc.SignerCkbPrivateKey;
try {
  signer = new ccc.SignerCkbPrivateKey(client, cfg.faucetPrivkey);
} catch {
  fail("FAUCET_PRIVKEY is not a valid secp256k1 private key");
}

const providerUrls = (() => {
  try {
    return loadProviderUrls(cfg.providersFile);
  } catch (e) {
    return fail(`cannot read providers file: ${e instanceof Error ? e.message : String(e)}`);
  }
})();

const fileProviders = new ProviderDirectory(providerUrls);
const providers = cfg.registry
  ? new RegistryDirectory(client, fileProviders, {
      allowLoopback: cfg.registryAllowLoopback,
      locks: cfg.registryLocks,
      log: (line) => console.error(`mucelent-site: ${line}`),
    })
  : fileProviders;

const app = createApp({
  faucet: createFaucet(signer),
  limits: new LimitStore(cfg.dbPath, { globalDailyLimit: cfg.faucetDailyCap }),
  providers,
  client,
  webDist: cfg.webDist,
  secrets: [cfg.faucetPrivkey],
});

const faucetAddress = await signer.getRecommendedAddress();
if (cfg.registry) void providers.list().catch(() => undefined); // warm the 60 s registry cache
serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info) => {
  console.log(`mucelent-site listening on http://${cfg.host}:${info.port} (faucet ${faucetAddress}, providers from ${cfg.registry ? "chain registry" : "providers.json"})`);
});
