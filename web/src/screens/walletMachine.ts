// The wallet screen's state flow as a pure reducer: no timers, no I/O, no React. The view
// (Wallet.tsx) runs the side effects for the current state and feeds their results back in as
// events. Events that do not belong to the current state are ignored, so a late result from a
// state the user has already left can never move the screen.

import {
  ChannelClosedError,
  ChannelOpenTimeoutError,
  DEFAULT_FUNDING_SHANNONS,
  FiberUnavailableError,
  InsufficientFundsError,
  InvalidPeerAddressError,
  OPEN_HEADROOM_SHANNONS,
  PeerConnectError,
  WrongNetworkError,
  normalizePubkey,
  UnsupportedTransportError,
  validateNativeMultiaddr,
  validateWsMultiaddr,
  type ChannelInfo,
} from "../fiber/ListenerNode";
import { FAUCET_URL } from "../api/topup";

/** On-chain CKB needed to open a channel: 500 CKB funding + 100 CKB headroom. */
export const NEED_SHANNONS = DEFAULT_FUNDING_SHANNONS + OPEN_HEADROOM_SHANNONS;
export const FUNDS_POLL_MS = 5_000;
export const FUNDS_WAIT_MS = 5 * 60_000;

export type TopupProblem =
  | { kind: "limit"; faucetUrl: string }
  | { kind: "unavailable"; faucetUrl: string }
  | { kind: "slow"; faucetUrl: string; txHash: string | null };

export type WalletState =
  | { kind: "starting" }
  | { kind: "needs_funds"; address: string; balance: bigint; problem: TopupProblem | null }
  | { kind: "topping_up"; address: string; balance: bigint }
  | { kind: "waiting_for_funds"; address: string; balance: bigint; txHash: string | null; uncertain: boolean; since: number; faucetUrl: string }
  | { kind: "ready_to_open"; address: string; balance: bigint }
  | { kind: "channel_low"; address: string; balance: bigint; channelBalance: bigint }
  | { kind: "opening_channel"; address: string; balance: bigint; since: number }
  | { kind: "ready" }
  | { kind: "error"; message: string };

export type WalletEvent =
  /** `channels`: every non-closed channel to the provider (ListenerNode.channelsTo). */
  | { type: "started"; address: string; balance: bigint; channels: ChannelInfo[]; priceShannons: bigint; now: number }
  | { type: "start_failed"; message: string }
  | { type: "topup" }
  | { type: "topup_sent"; txHash: string; now: number }
  | { type: "topup_failed"; kind: "limit" | "uncertain" | "unavailable"; faucetUrl: string; now: number }
  /** One balance poll while waiting for a top-up; `balance` null means the poll failed. */
  | { type: "funds_poll"; balance: bigint | null; now: number }
  /**
   * The listener asked to open (or add) a channel. Always handed to openChannel, which re-checks
   * the channels under its lock: it waits on a pending channel (perhaps opened since start, or in
   * another tab) and only reports insufficient funds when there is nothing to wait on.
   */
  | { type: "open"; now: number }
  | { type: "opened" }
  /** `insufficientHave` is set when the node refused for lack of on-chain CKB. */
  | { type: "open_failed"; insufficientHave: bigint | null; message: string }
  | { type: "retry" }
  | { type: "node_changed" };

export const initialWalletState: WalletState = { kind: "starting" };

const FALLBACK_FAUCET = FAUCET_URL;
const PENDING = new Set([
  "NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment", "AwaitingTxSignatures", "AwaitingChannelReady",
]);

function afterStart(e: Extract<WalletEvent, { type: "started" }>): WalletState {
  const { address, balance, channels } = e;
  const ready = channels.filter((c) => c.state === "ChannelReady");
  if (ready.some((c) => c.localBalance >= e.priceShannons)) return { kind: "ready" };
  // A pending channel beats a too-small ready one: it is probably the "Add funds" channel from
  // before a reload, and its 500 CKB are already locked, so asking for funds again would waste
  // the one rate-limited top-up.
  if (channels.some((c) => PENDING.has(c.state))) return { kind: "opening_channel", address, balance, since: e.now };
  if (ready.length > 0) {
    const channelBalance = ready.reduce((m, c) => (c.localBalance > m ? c.localBalance : m), 0n);
    return { kind: "channel_low", address, balance, channelBalance };
  }
  if (balance >= NEED_SHANNONS) return { kind: "ready_to_open", address, balance };
  return { kind: "needs_funds", address, balance, problem: null };
}

export function walletReducer(state: WalletState, event: WalletEvent): WalletState {
  if (event.type === "node_changed") return initialWalletState;
  switch (state.kind) {
    case "starting":
      if (event.type === "started") return afterStart(event);
      if (event.type === "start_failed") return { kind: "error", message: event.message };
      return state;
    case "needs_funds":
      if (event.type === "topup") return { kind: "topping_up", address: state.address, balance: state.balance };
      if (event.type === "retry") return initialWalletState;
      return state;
    case "topping_up": {
      const { address, balance } = state;
      if (event.type === "topup_sent") {
        return { kind: "waiting_for_funds", address, balance, txHash: event.txHash, uncertain: false, since: event.now, faucetUrl: FALLBACK_FAUCET };
      }
      if (event.type !== "topup_failed") return state;
      if (event.kind === "uncertain") {
        return { kind: "waiting_for_funds", address, balance, txHash: null, uncertain: true, since: event.now, faucetUrl: event.faucetUrl };
      }
      return { kind: "needs_funds", address, balance, problem: { kind: event.kind, faucetUrl: event.faucetUrl } };
    }
    case "waiting_for_funds": {
      if (event.type !== "funds_poll") return state;
      const balance = event.balance ?? state.balance;
      if (balance >= NEED_SHANNONS) return { kind: "opening_channel", address: state.address, balance, since: event.now };
      if (event.now - state.since >= FUNDS_WAIT_MS) {
        return { kind: "needs_funds", address: state.address, balance, problem: { kind: "slow", faucetUrl: state.faucetUrl, txHash: state.txHash } };
      }
      return balance === state.balance ? state : { ...state, balance };
    }
    case "ready_to_open":
    case "channel_low":
      if (event.type !== "open") return state;
      return { kind: "opening_channel", address: state.address, balance: state.balance, since: event.now };
    case "opening_channel":
      if (event.type === "opened") return { kind: "ready" };
      if (event.type !== "open_failed") return state;
      if (event.insufficientHave !== null) return { kind: "needs_funds", address: state.address, balance: event.insufficientHave, problem: null };
      return { kind: "error", message: event.message };
    case "error":
      return event.type === "retry" ? initialWalletState : state;
    case "ready":
      return state;
  }
}

/** The provider's Fiber peer, or null when it cannot be paid (missing or invalid key or address). */
export function providerPeer(
  p: { fnnPubkey: string | null; fnnWsAddr: string | null; fnnP2pAddr?: string | null },
): { pubkey: string; wsAddr: string; p2pAddr: string | null } | null {
  if (p.fnnPubkey === null || p.fnnWsAddr === null) return null;
  let peer: { pubkey: string; wsAddr: string };
  try {
    peer = { pubkey: normalizePubkey(p.fnnPubkey), wsAddr: validateWsMultiaddr(p.fnnWsAddr) };
  } catch {
    return null;
  }
  // Optional and only for a listener's own fnn: a bad one is dropped, the ws address still works.
  return { ...peer, p2pAddr: plainTcpAddr(p.fnnP2pAddr) };
}

function plainTcpAddr(addr: string | null | undefined): string | null {
  if (addr === null || addr === undefined) return null;
  try {
    const a = validateNativeMultiaddr(addr);
    return /\/ws\//.test(a) ? null : a;
  } catch {
    return null;
  }
}

/** A sentence for the listener; `providerName` is untrusted and must only ever be rendered as text. */
export function openErrorMessage(e: unknown, providerName: string): string {
  if (e instanceof PeerConnectError) return `Couldn't reach ${providerName}'s Fiber node. It may be offline; try again in a moment or pick another provider.`;
  if (e instanceof ChannelOpenTimeoutError) return "The channel wasn't ready after 5 minutes. Try again: a channel still being set up is picked up, not opened twice.";
  if (e instanceof ChannelClosedError) return `${providerName}'s node closed the channel before it was ready. Try again, or pick another provider.`;
  if (e instanceof WrongNetworkError) return "This Fiber node is not on CKB testnet. Mucelent only pays on testnet.";
  if (e instanceof InsufficientFundsError) return "Not enough CKB on-chain to open the channel.";
  if (e instanceof UnsupportedTransportError) {
    return `Your own node can't dial ${providerName}: fnn has no wss transport and ${providerName} publishes no plain TCP address. Use the in-browser node for this provider.`;
  }
  if (e instanceof InvalidPeerAddressError) return `${providerName} published a peer address we won't dial. Pick another provider.`;
  if (e instanceof FiberUnavailableError) return "Your Fiber node isn't responding. Check it is running, then try again.";
  if (e instanceof Error) return `Something went wrong: ${e.message.slice(0, 300)}`;
  return "Something went wrong. Try again.";
}
