import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRegistryLocks, type RegistryLock } from "./registry.js";

export interface Config {
  faucetPrivkey: `0x${string}`;
  port: number;
  host: string;
  rpcUrl: string | undefined;
  dbPath: string;
  webDist: string;
  providersFile: string;
  /** REGISTRY=1: list providers from the on-chain MUCPROV1 registry (providers.json is the fallback). */
  registry: boolean;
  /** REGISTRY_ALLOW_LOOPBACK=1: let registry urls point at loopback (local runs only). */
  registryAllowLoopback: boolean;
  /** REGISTRY_LOCKS: the registrant locks whose MUCPROV1 cells are listed (at most 20). */
  registryLocks: RegistryLock[];
  /** FAUCET_DAILY_CAP: payouts across all clients per rolling 24 h (default 40). */
  faucetDailyCap: number;
}

/** A startup configuration problem. Its message never contains a secret value. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

const siteDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function loadConfig(env: Record<string, string | undefined>): Config {
  const raw = env.FAUCET_PRIVKEY?.trim();
  if (!raw) {
    throw new ConfigError("FAUCET_PRIVKEY is not set; refusing to start (the top-up faucet needs it)");
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
    throw new ConfigError("FAUCET_PRIVKEY is malformed: expected 32 bytes of hex, optionally 0x-prefixed");
  }
  const port = Number(env.PORT ?? "8480");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError("PORT must be an integer between 0 and 65535");
  }
  const rpcUrl = env.CKB_RPC_URL?.trim() || undefined;
  if (rpcUrl !== undefined && !/^(https?|wss?):\/\//.test(rpcUrl)) {
    throw new ConfigError("CKB_RPC_URL must be an http(s) or ws(s) URL");
  }
  const capRaw = env.FAUCET_DAILY_CAP?.trim() || "40";
  const faucetDailyCap = /^\d+$/.test(capRaw) ? Number(capRaw) : NaN;
  if (!Number.isSafeInteger(faucetDailyCap) || faucetDailyCap < 1) {
    throw new ConfigError("FAUCET_DAILY_CAP must be a positive integer");
  }
  const registry = env.REGISTRY?.trim() === "1";
  let registryLocks: RegistryLock[];
  try {
    registryLocks = parseRegistryLocks(env.REGISTRY_LOCKS ?? "");
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message : "REGISTRY_LOCKS is malformed");
  }
  if (registry && registryLocks.length === 0) {
    throw new ConfigError("REGISTRY=1 needs REGISTRY_LOCKS (comma-separated codeHash:hashType:args lock scripts)");
  }
  return {
    faucetPrivkey: `0x${raw.replace(/^0x/, "").toLowerCase()}`,
    port,
    host: env.HOST?.trim() || "127.0.0.1",
    rpcUrl,
    dbPath: env.LIMITS_DB?.trim() || join(siteDir, "data", "limits.sqlite"),
    webDist: env.WEB_DIST?.trim() || resolve(siteDir, "..", "web", "dist"),
    providersFile: env.PROVIDERS_FILE?.trim() || join(siteDir, "providers.json"),
    registry,
    registryLocks,
    registryAllowLoopback: env.REGISTRY_ALLOW_LOOPBACK?.trim() === "1",
    faucetDailyCap,
  };
}
