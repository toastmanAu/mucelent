// Headless driver for the spike page using a persistent profile.
// Usage: node drive.mjs <action> [arg…]   actions: info | peers | channels | open <multiaddr> <ckb> | pay <invoice> | getpay <hash> | wait-ready <secs>
import { chromium } from "playwright";
import os from "node:os";
const [action, ...args] = process.argv.slice(2);
const ctx = await chromium.launchPersistentContext(`${os.homedir()}/.local/share/mucelent/spike-browser`, { headless: true });
const p = ctx.pages()[0] ?? await ctx.newPage();
await p.goto(process.env.SPIKE_URL ?? "http://127.0.0.1:5190/");
await p.waitForFunction(() => document.getElementById("addr").textContent.startsWith("ckt") || document.getElementById("status").textContent.startsWith("ERROR"), null, { timeout: 90000 });
await p.waitForTimeout(3000);
const res = await p.evaluate(async ([action, args]) => {
  const f = window.fiber;
  const hex = (n) => "0x" + n.toString(16);
  switch (action) {
    case "info": return { status: document.getElementById("status").textContent, addr: document.getElementById("addr").textContent, bal: document.getElementById("bal").textContent, node: await f.nodeInfo() };
    case "peers": return await f.listPeers();
    case "channels": return await f.invokeCommand("list_channels", [{}]);
    case "open": {
      const [addr, ckb] = args;
      await f.connectPeer({ address: addr });
      const pid = addr.split("/p2p/")[1];
      let peers, peer;
      for (let i = 0; i < 20 && !peer; i++) {
        peers = (await f.listPeers()).peers;
        peer = peers.find((x) => x.address.includes(pid) || x.peer_id === pid);
        if (!peer) await new Promise((r) => setTimeout(r, 1000));
      }
      if (!peer) return { error: "peer not found after connect", peers };
      const t = performance.now();
      const r = await f.invokeCommand("open_channel", [{ pubkey: peer.pubkey, funding_amount: hex(BigInt(ckb) * 100000000n), public: false }]);
      const out = { r, open_rpc_ms: Math.round(performance.now() - t), pubkey: peer.pubkey, states: [] };
      // keep the node alive until the channel is ready (negotiation + funding tx confirmation)
      while (performance.now() - t < 600000) {
        const c = (await f.invokeCommand("list_channels", [{}])).channels.find((c) => c.pubkey === peer.pubkey && c.state?.state_name !== "CLOSED");
        const st = c?.state?.state_name ?? "none";
        if (out.states[out.states.length - 1]?.s !== st) out.states.push({ s: st, ms: Math.round(performance.now() - t) });
        if (st === "ChannelReady") { out.channel = c; break; }
        await new Promise((r) => setTimeout(r, 2000));
      }
      return out;
    }
    case "wait-ready": {
      const t = performance.now(); let last;
      while (performance.now() - t < Number(args[0]) * 1000) {
        last = await f.invokeCommand("list_channels", [{}]);
        if (last.channels.some((c) => c.state?.state_name === "ChannelReady")) return { ready_after_ms: Math.round(performance.now() - t), last };
        await new Promise((r) => setTimeout(r, 3000));
      }
      return { timeout: true, last };
    }
    case "abandon": return await f.invokeCommand("abandon_channel", [{ channel_id: args[0] }]);
    case "payhold": {
      // send, then keep the node alive polling get_payment until Success/Failed (hold invoice stays Inflight until the provider acts)
      const [invoice, maxSecs] = args;
      const t = performance.now();
      const sent = await f.invokeCommand("send_payment", [{ invoice }]);
      const hash = sent.payment_hash;
      const timeline = [{ ms: 0, status: sent.status }];
      let last = sent;
      while (performance.now() - t < Number(maxSecs) * 1000) {
        last = await f.invokeCommand("get_payment", [{ payment_hash: hash }]);
        if (timeline[timeline.length - 1].status !== last.status) timeline.push({ ms: Math.round(performance.now() - t), status: last.status });
        if (last.status === "Success" || last.status === "Failed") break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { hash, sent, timeline, final: last, channels: (await f.invokeCommand("list_channels", [{}])).channels };
    }
    case "pay": return await f.invokeCommand("send_payment", [{ invoice: args[0] }]);
    case "getpay": return await f.invokeCommand("get_payment", [{ payment_hash: args[0] }]);
  }
}, [action, args]);
console.log(JSON.stringify(res, null, 2));
await ctx.close();
