import { DEFAULT_FUNDING_SHANNONS } from "../fiber/ListenerNode";
import { describe, expect, it } from "vitest";
import {
  ChannelClosedError,
  ChannelOpenTimeoutError,
  InsufficientFundsError,
  PeerConnectError,
  UnsupportedTransportError,
  WrongNetworkError,
} from "../fiber/ListenerNode";
import {
  FUNDS_WAIT_MS,
  NEED_SHANNONS,
  initialWalletState,
  openErrorMessage,
  providerPeer,
  walletReducer,
  type WalletEvent,
  type WalletState,
} from "./walletMachine";

const CKB = 100_000_000n;
const PRICE = 20n * CKB;
const ADDR = "ckt1qexample";
const PUB = "02" + "bb".repeat(32);
const WS = "/dns4/a-ws.example.org/tcp/443/wss/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw";
const FAUCET = "https://faucet.nervos.org/";

type Ch = { state: string; localBalance: bigint };
const started = (balance: bigint, channel: Ch | Ch[] | null): WalletEvent =>
  ({ type: "started", address: ADDR, balance, channels: channel === null ? [] : Array.isArray(channel) ? channel : [channel], priceShannons: PRICE, now: 1000 });
const run = (events: WalletEvent[], from: WalletState = initialWalletState): WalletState =>
  events.reduce(walletReducer, from);

describe("walletReducer", () => {
  it("starts in starting and needs 270 CKB (200 funding + 70)", () => {
    expect(initialWalletState).toEqual({ kind: "starting" });
    expect(NEED_SHANNONS).toBe(270n * CKB);
  });

  it("one 1,000 CKB top-up funds channels to two providers, with room for a third", () => {
    // An open spends the funding plus a fee of a few thousand shannons (measured live).
    const open = DEFAULT_FUNDING_SHANNONS + 10_000n;
    expect(run([started(1000n * CKB - open, null)])).toMatchObject({ kind: "ready_to_open" });
    expect(run([started(1000n * CKB - 2n * open, null)])).toMatchObject({ kind: "ready_to_open" });
  });

  it("an empty node with no channel needs funds", () => {
    expect(run([started(269n * CKB, null)])).toEqual({ kind: "needs_funds", address: ADDR, balance: 269n * CKB, problem: null });
  });

  it("a funded node with no channel offers to open one", () => {
    expect(run([started(270n * CKB, null)])).toMatchObject({ kind: "ready_to_open", balance: 270n * CKB });
  });

  it("a ready channel at or above the price is ready", () => {
    expect(run([started(0n, { state: "ChannelReady", localBalance: PRICE })])).toEqual({ kind: "ready" });
  });

  it("a ready channel below the price asks to add funds to the channel", () => {
    expect(run([started(0n, { state: "ChannelReady", localBalance: PRICE - 1n })]))
      .toMatchObject({ kind: "channel_low", channelBalance: PRICE - 1n });
  });

  it("a pending channel resumes the opening step", () => {
    expect(run([started(0n, { state: "AwaitingChannelReady", localBalance: 500n * CKB })]))
      .toMatchObject({ kind: "opening_channel", since: 1000 });
  });

  it("start failure is an error; retry starts again", () => {
    const s = run([{ type: "start_failed", message: "boom" }]);
    expect(s).toEqual({ kind: "error", message: "boom" });
    expect(walletReducer(s, { type: "retry" })).toEqual({ kind: "starting" });
  });

  it("top-up sent waits for funds, then opens when the balance arrives", () => {
    let s = run([started(0n, null), { type: "topup" }]);
    expect(s.kind).toBe("topping_up");
    s = walletReducer(s, { type: "topup_sent", txHash: "0xabc", now: 5000 });
    expect(s).toMatchObject({ kind: "waiting_for_funds", txHash: "0xabc", uncertain: false, since: 5000 });
    s = walletReducer(s, { type: "funds_poll", balance: 100n * CKB, now: 10_000 });
    expect(s).toMatchObject({ kind: "waiting_for_funds", balance: 100n * CKB });
    s = walletReducer(s, { type: "funds_poll", balance: null, now: 15_000 }); // a failed poll keeps waiting
    expect(s).toMatchObject({ kind: "waiting_for_funds", balance: 100n * CKB });
    s = walletReducer(s, { type: "funds_poll", balance: 1000n * CKB, now: 20_000 });
    expect(s).toMatchObject({ kind: "opening_channel", since: 20_000, balance: 1000n * CKB });
    expect(walletReducer(s, { type: "opened" })).toEqual({ kind: "ready" });
  });

  it("gives up waiting after 5 minutes and shows the faucet fallback with the tx", () => {
    let s = run([started(0n, null), { type: "topup" }, { type: "topup_sent", txHash: "0xabc", now: 0 }]);
    s = walletReducer(s, { type: "funds_poll", balance: 0n, now: FUNDS_WAIT_MS - 1 });
    expect(s.kind).toBe("waiting_for_funds");
    s = walletReducer(s, { type: "funds_poll", balance: null, now: FUNDS_WAIT_MS });
    expect(s).toEqual({ kind: "needs_funds", address: ADDR, balance: 0n, problem: { kind: "slow", faucetUrl: FAUCET, txHash: "0xabc" } });
  });

  it("429 shows the limit problem with the faucet link", () => {
    const s = run([started(0n, null), { type: "topup" }, { type: "topup_failed", kind: "limit", faucetUrl: FAUCET, now: 0 }]);
    expect(s).toEqual({ kind: "needs_funds", address: ADDR, balance: 0n, problem: { kind: "limit", faucetUrl: FAUCET } });
  });

  it("topup_uncertain keeps checking the balance instead of offering a retry", () => {
    const s = run([started(0n, null), { type: "topup" }, { type: "topup_failed", kind: "uncertain", faucetUrl: FAUCET, now: 7 }]);
    expect(s).toMatchObject({ kind: "waiting_for_funds", txHash: null, uncertain: true, since: 7 });
  });

  it("other top-up failures show the faucet fallback", () => {
    const s = run([started(0n, null), { type: "topup" }, { type: "topup_failed", kind: "unavailable", faucetUrl: FAUCET, now: 0 }]);
    expect(s).toMatchObject({ kind: "needs_funds", problem: { kind: "unavailable", faucetUrl: FAUCET } });
  });

  it("open always hands over to openChannel, which re-checks channels and funds under its lock", () => {
    const low = run([started(700n * CKB, { state: "ChannelReady", localBalance: 1n })]);
    expect(walletReducer(low, { type: "open", now: 9 })).toMatchObject({ kind: "opening_channel", since: 9 });
    // Even with too little on-chain: a channel may have gone pending since start; openChannel waits
    // on it, and only reports insufficient funds when there is nothing to wait on.
    const poor = run([started(10n * CKB, { state: "ChannelReady", localBalance: 1n })]);
    const opening = walletReducer(poor, { type: "open", now: 9 });
    expect(opening).toMatchObject({ kind: "opening_channel" });
    expect(walletReducer(opening, { type: "open_failed", insufficientHave: 10n * CKB, message: "x" }))
      .toMatchObject({ kind: "needs_funds", balance: 10n * CKB });
  });

  it("a pending channel next to a low ready one resumes opening, not channel_low or needs_funds", () => {
    const s = run([started(100n * CKB, [
      { state: "ChannelReady", localBalance: 5n * CKB },
      { state: "AwaitingChannelReady", localBalance: 500n * CKB },
    ])]);
    expect(s).toMatchObject({ kind: "opening_channel" });
  });

  it("any ready channel that covers the price wins, and channel_low reports the richest ready one", () => {
    expect(run([started(0n, [{ state: "ChannelReady", localBalance: 5n }, { state: "ChannelReady", localBalance: PRICE }])]))
      .toEqual({ kind: "ready" });
    expect(run([started(0n, [{ state: "ShuttingDown", localBalance: PRICE }, { state: "ChannelReady", localBalance: 7n }, { state: "ChannelReady", localBalance: 5n }])]))
      .toMatchObject({ kind: "channel_low", channelBalance: 7n });
  });

  it("an insufficient-funds failure while opening goes back to needs_funds", () => {
    const s = run([started(600n * CKB, null), { type: "open", now: 0 }, { type: "open_failed", insufficientHave: 5n, message: "x" }]);
    expect(s).toMatchObject({ kind: "needs_funds", balance: 5n, problem: null });
    const e = run([started(600n * CKB, null), { type: "open", now: 0 }, { type: "open_failed", insufficientHave: null, message: "nope" }]);
    expect(e).toEqual({ kind: "error", message: "nope" });
  });

  it("ignores events that do not belong to the current state (stale async results)", () => {
    const s = run([started(0n, null)]);
    for (const ev of [
      { type: "opened" }, { type: "topup_sent", txHash: "0x1", now: 0 }, { type: "funds_poll", balance: 10_000n * CKB, now: 0 },
      started(0n, { state: "ChannelReady", localBalance: PRICE }),
    ] as WalletEvent[]) {
      expect(walletReducer(s, ev)).toBe(s);
    }
  });

  it("a node swap restarts from any state", () => {
    expect(walletReducer(run([started(0n, null)]), { type: "node_changed" })).toEqual({ kind: "starting" });
  });
});

describe("providerPeer", () => {
  const info = { fnnPubkey: PUB, fnnWsAddr: WS };
  it("returns a normalised pubkey and the ws address", () => {
    expect(providerPeer({ ...info, fnnPubkey: "0x" + PUB.toUpperCase() })).toEqual({ pubkey: PUB, wsAddr: WS, p2pAddr: null });
  });
  it("carries a valid plain TCP address for a listener's own node; drops an invalid one", () => {
    const tcp = "/ip4/127.0.0.1/tcp/8240/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw";
    expect(providerPeer({ ...info, fnnP2pAddr: tcp })).toEqual({ pubkey: PUB, wsAddr: WS, p2pAddr: tcp });
    expect(providerPeer({ ...info, fnnP2pAddr: "/ip4/127.0.0.1/tcp/8240" })).toEqual({ pubkey: PUB, wsAddr: WS, p2pAddr: null });
    expect(providerPeer({ ...info, fnnP2pAddr: WS })).toEqual({ pubkey: PUB, wsAddr: WS, p2pAddr: null });
  });
  it("is null when either is missing or invalid", () => {
    expect(providerPeer({ ...info, fnnPubkey: null })).toBeNull();
    expect(providerPeer({ ...info, fnnWsAddr: null })).toBeNull();
    expect(providerPeer({ ...info, fnnPubkey: "04" + "aa".repeat(32) })).toBeNull();
    expect(providerPeer({ ...info, fnnWsAddr: "/ip4/1.2.3.4/tcp/8228/p2p/Qmd2hMcQdjVPRgvaRkZ9Uvk2C8woD7G4mzV5cw8qhdbPrw" })).toBeNull();
  });
});

describe("openErrorMessage", () => {
  it("speaks human for each typed failure", () => {
    expect(openErrorMessage(new PeerConnectError("x"), "Night Owl")).toMatch(/couldn't reach Night Owl/i);
    expect(openErrorMessage(new UnsupportedTransportError("x"), "Night Owl")).toMatch(/your own node can't dial Night Owl.*in-browser node/i);
    expect(openErrorMessage(new ChannelOpenTimeoutError("x"), "Night Owl")).toMatch(/5 minutes/);
    expect(openErrorMessage(new ChannelClosedError(null), "Night Owl")).toMatch(/closed/i);
    expect(openErrorMessage(new WrongNetworkError("0x1"), "Night Owl")).toMatch(/testnet/);
    expect(openErrorMessage(new InsufficientFundsError(1n, 2n), "N")).toMatch(/not enough/i);
    expect(openErrorMessage("weird", "N")).toMatch(/something went wrong/i);
  });
});
