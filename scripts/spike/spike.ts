import { Fiber, randomSecretKey } from "@nervosnetwork/fiber-js";
import { parseDocument } from "yaml";

const CKB_RPC = "https://testnet.ckbapp.dev/";
const DB_PREFIX = "/mucelent-spike";
const $ = (id: string) => document.getElementById(id) as HTMLInputElement & HTMLElement;
const out = (label: string, v: unknown) => {
  const s = `[${new Date().toISOString()}] ${label}\n${typeof v === "string" ? v : JSON.stringify(v, null, 2)}\n\n`;
  $("out").textContent = s + $("out").textContent;
  console.log(label, v);
};
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

// Keys persist in localStorage so a reload keeps the same node identity.
function loadKey(name: string): Uint8Array {
  const k = localStorage.getItem(name);
  if (k) return fromHex(k);
  const nk = randomSecretKey();
  localStorage.setItem(name, toHex(nk));
  return nk;
}

// CKB full address (bech32m, format 0x00) from a lock script.
const CH = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(v: number[]) {
  const g = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let c = 1;
  for (const x of v) {
    const b = c >>> 25;
    c = ((c & 0x1ffffff) << 5) ^ x;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) c ^= g[i];
  }
  return c >>> 0;
}
function toFiveBit(d: number[]) {
  let acc = 0, bits = 0; const r: number[] = [];
  for (const b of d) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; r.push((acc >> bits) & 31); } acc &= (1 << bits) - 1; }
  if (bits) r.push((acc << (5 - bits)) & 31);
  return r;
}
function lockToAddress(s: { code_hash: string; hash_type: string; args: string }, hrp = "ckt") {
  const ht = { data: 0, type: 1, data1: 2, data2: 4 }[s.hash_type]!;
  const payload = [0, ...fromHex(s.code_hash.slice(2)), ht, ...fromHex(s.args.slice(2))];
  const d = toFiveBit(payload);
  const hx = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const m = polymod([...hx, ...d, 0, 0, 0, 0, 0, 0]) ^ 0x2bc830a3;
  return hrp + "1" + d.map((x) => CH[x]).join("") + [0, 1, 2, 3, 4, 5].map((i) => CH[(m >>> (5 * (5 - i))) & 31]).join("");
}

async function ckbRpc(method: string, params: unknown[]) {
  const r = await fetch(CKB_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) });
  return (await r.json()).result;
}

const fiber = new Fiber();
(window as any).fiber = fiber;
let lock: any;

async function refreshBalance() {
  if (!lock) return;
  const res = await ckbRpc("get_cells_capacity", [{ script: lock, script_type: "lock" }]);
  $("bal").textContent = res ? `${Number(BigInt(res.capacity) / 100000000n)} CKB (block ${parseInt(res.block_number, 16)})` : "unknown";
}

async function main() {
  const fiberKey = loadKey("spike.fiberKey");
  const ckbKey = loadKey("spike.ckbKey");
  // failsafe schema keeps 0x.. hashes as strings (core schema would parse them as ints), but cannot emit booleans,
  // so announce_listening_addr is forced to a plain `false` by text replacement.
  const cfg = parseDocument(fiber.getDefaultConfig("testnet", CKB_RPC), { schema: "failsafe" });
  cfg.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
  cfg.setIn(["fiber", "bootnode_addrs"], [
    "/dns4/thrall.fiber.channel/tcp/443/wss/p2p/Qmes1EBD4yNo9Ywkfe6eRw9tG1nVNGLDmMud1xJMsoYFKy",
    "/dns4/onyxia.fiber.channel/tcp/443/wss/p2p/QmdyQWjPtbK4NWWsvy8s69NGJaQULwgeQDT5ZpNDrTNaeV",
  ]);
  const t0 = performance.now();
  await fiber.start(cfg.toString({ lineWidth: 0 }).replace(/announce_listening_addr: .*/, "announce_listening_addr: false"), fiberKey, ckbKey, undefined, "info", DB_PREFIX);
  const info = await fiber.nodeInfo();
  lock = info.default_funding_lock_script;
  $("status").textContent = `running (started in ${Math.round(performance.now() - t0)} ms)`;
  $("addr").textContent = lockToAddress(lock);
  $("pub").textContent = info.pubkey;
  out("node_info", info);
  await refreshBalance().catch((e) => out("balance error", String(e)));
}

const wrap = (id: string, fn: () => Promise<unknown>) =>
  $(id).addEventListener("click", async () => { try { out(id, await fn()); } catch (e) { out(id + " ERROR", String((e as Error)?.message ?? e)); } });

wrap("open", async () => {
  const addr = $("peer").value.trim();
  await fiber.connectPeer({ address: addr });
  const pubkeyPeer = (await fiber.listPeers()).peers.find((p: any) => addr.endsWith(p.peer_id ?? "\0")) ?? (await fiber.listPeers()).peers[0];
  const t = performance.now();
  const r = await fiber.invokeCommand("open_channel", [{ pubkey: (pubkeyPeer as any).pubkey, funding_amount: "0x" + (BigInt($("amt").value) * 100000000n).toString(16), public: false }]);
  (r as any)._elapsed_ms = Math.round(performance.now() - t);
  return r;
});
wrap("channels", () => fiber.invokeCommand("list_channels", [{}]));
wrap("peers", () => fiber.listPeers());
wrap("pay", () => fiber.invokeCommand("send_payment", [{ invoice: $("inv").value.trim() }]));
wrap("getpay", () => fiber.invokeCommand("get_payment", [{ payment_hash: $("hash").value.trim() }]));
$("refresh").addEventListener("click", () => refreshBalance());
$("wipe").addEventListener("click", async () => {
  localStorage.clear();
  for (const d of await indexedDB.databases()) if (d.name) indexedDB.deleteDatabase(d.name);
  location.reload();
});

main().catch((e) => { $("status").textContent = "ERROR: " + e; out("start error", String(e?.stack ?? e)); });
