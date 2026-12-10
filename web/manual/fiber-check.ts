// Manual testnet check for BrowserNode (Task 13). Not part of the app build.
// Serve with `npx vite --host 127.0.0.1 --port 5191` from web/ and open /manual/fiber-check.html.
// Exposes `window.check` for a Playwright driver; it never prints the node key.
// If the page is served under another origin by request interception, Chromium's local-network
// checks block ws://127.0.0.1, so use the provider's public wss address instead.
import { BrowserNode } from "../src/fiber/BrowserNode";
import { bytesToHex } from "../src/fiber/ListenerNode";

// ?identity=spike (only on the spike's origin, http://127.0.0.1:5190) restores the day-1 spike
// node's funded keys through importKey and reuses its fiber-js database, so its channel is reused.
const spike = new URLSearchParams(location.search).get("identity") === "spike";
const node = new BrowserNode(spike
  ? { dbPrefix: "/mucelent-spike", keyDbName: "mucelent-manual-check-spike-key" }
  : { dbPrefix: "/mucelent-manual-check", keyDbName: "mucelent-manual-check-key" });
const status = document.getElementById("status")!;

async function restoreSpikeIdentity(): Promise<void> {
  const f = localStorage.getItem("spike.fiberKey");
  const c = localStorage.getItem("spike.ckbKey");
  if (!f || !c) throw new Error("spike keys not found in this origin's localStorage");
  await node.importKey(`0x${f}${c}`);
}

const check = {
  node,
  async info() {
    await node.start();
    return { address: await node.ckbAddress(), balance: String(await node.onchainBalance()) };
  },
  async channel(pubkey: string) {
    const c = await node.channelTo(pubkey);
    return c && { state: c.state, localBalance: String(c.localBalance) };
  },
  async open(pubkey: string, wsAddr: string) {
    const t = performance.now();
    await node.openChannel(pubkey, wsAddr);
    return { readyMs: Math.round(performance.now() - t), channel: await check.channel(pubkey) };
  },
  async pay(invoice: string, expectedHash: string) {
    const t = performance.now();
    const { paymentHash } = await node.pay(invoice, expectedHash);
    return { paymentHash, ms: Math.round(performance.now() - t) };
  },
  async wait(hash: string) {
    const t = performance.now();
    const r = await node.waitPreimage(hash, AbortSignal.timeout(10 * 60_000));
    const ms = Math.round(performance.now() - t);
    return r.status === "Success" ? { status: r.status, preimage: bytesToHex(r.preimage), ms } : { ...r, ms };
  },
  /** Debug: one raw Fiber command, then list_peers every second for `secs`. */
  async raw(method: string, paramsJson: string, secs = "0") {
    const call = (node as unknown as { call(m: string, p?: unknown): Promise<unknown> }).call.bind(node);
    const out: unknown[] = [await call(method, paramsJson ? JSON.parse(paramsJson) : undefined)];
    for (let i = 0; i < Number(secs); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      out.push({ t: i + 1, peers: await call("list_peers") });
    }
    return out;
  },
  /** Steps 4-5 in one page session: open (or reuse) the channel, pay the hold invoice, wait for K. */
  async run(pubkey: string, wsAddr: string, invoice: string, expectedHash: string) {
    const info = await check.info();
    const open = await check.open(pubkey, wsAddr);
    const paid = await check.pay(invoice, expectedHash);
    const waited = await check.wait(paid.paymentHash);
    return { info, open, paid, waited, channelAfter: await check.channel(pubkey) };
  },
};
(window as unknown as { check: typeof check }).check = check;
(spike ? restoreSpikeIdentity() : Promise.resolve()).then(() => check.info()).then((i) => { status.textContent = `running ${i.address}`; }, (e: unknown) => { status.textContent = `ERROR ${String(e)}`; });
