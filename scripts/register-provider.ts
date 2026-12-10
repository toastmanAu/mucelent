// Register (or re-register) a Mucelent provider in the on-chain MUCPROV1 registry (CKB testnet).
//
//   site/node_modules/.bin/tsx scripts/register-provider.ts \
//     --provider-url http://127.0.0.1:8500 --key-file <path> [--dry-run]
//
// --provider-url is where /info is read. The url REGISTERED is /info.public_url (or, without one,
// --provider-url), and it must be https on a public host: the site never lists anything else.
//
// The key file must hold a PLAINTEXT 32-byte hex secp256k1 key. It is never printed or logged.
// CKB_RPC_URL selects a node (default: CCC's public testnet endpoints).
import { readFileSync } from "node:fs";
import { buildRegistrationTx, ccc, registrationUrl } from "../site/src/registry-tx.js";
import { validateRecord } from "../site/src/registry.js";

function usage(msg: string): never {
  console.error(`register-provider: ${msg}`);
  console.error("usage: register-provider.ts --provider-url <http(s)://host:port> --key-file <path> [--dry-run]");
  process.exit(2);
}

function parseArgs(argv: string[]): { providerUrl: string; keyFile: string; dryRun: boolean } {
  let providerUrl: string | undefined;
  let keyFile: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--provider-url") providerUrl = argv[++i];
    else if (a === "--key-file") keyFile = argv[++i];
    else usage(`unknown argument ${a}`);
  }
  if (!providerUrl || !/^https?:\/\//.test(providerUrl)) usage("--provider-url must be an http(s) URL");
  if (!keyFile) usage("--key-file is required");
  return { providerUrl: providerUrl.replace(/\/+$/, ""), keyFile, dryRun };
}

/** Reads the key without ever echoing it. Encrypted (non-hex) key files are refused. */
function readKey(path: string): `0x${string}` {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8").trim();
  } catch {
    usage(`cannot read key file ${path}`);
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
    usage(`key file ${path} is not a plaintext 32-byte hex key (encrypted?); refusing`);
  }
  return `0x${raw.replace(/^0x/, "").toLowerCase()}`;
}

async function readInfo(providerUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${providerUrl}/info`, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!res.ok) throw new Error(`/info answered ${res.status}`);
  const info: unknown = await res.json();
  if (info === null || typeof info !== "object" || Array.isArray(info)) throw new Error("/info is not an object");
  return info as Record<string, unknown>;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const key = readKey(args.keyFile);
  const info = await readInfo(args.providerUrl);
  const url = await registrationUrl(info, args.providerUrl);
  const record = validateRecord({ id: info.id, url, fnn_pubkey: info.fnn_pubkey });
  if (!record) throw new Error("/info does not give a valid id and fnn_pubkey (or the url is invalid)");

  const rpcUrl = process.env.CKB_RPC_URL?.trim();
  const client = rpcUrl ? new ccc.ClientPublicTestnet({ url: rpcUrl, fallbacks: [] }) : new ccc.ClientPublicTestnet();
  const signer = new ccc.SignerCkbPrivateKey(client, key);
  const address = await signer.getRecommendedAddress();

  const r = await buildRegistrationTx(signer, record);
  console.log(JSON.stringify({
    record,
    address,
    capacity_ckb: ccc.fixedPointToString(r.capacity),
    size_bytes: r.size,
    fee_shannons: r.fee.toString(),
    replaces: r.replaced.map((o) => `${o.txHash}:${Number(o.index)}`),
    tx_hash: r.signed.hash(),
    dry_run: args.dryRun,
  }, null, 2));
  if (args.dryRun) return;
  const answered = await client.sendTransaction(r.signed);
  if (answered !== r.signed.hash()) throw new Error(`node answered ${answered}, signed ${r.signed.hash()}`);
  console.log(`sent ${answered}`);
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    // CCC errors never carry the key; the message is printed alone, without a stack or cause.
    console.error(`register-provider: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
