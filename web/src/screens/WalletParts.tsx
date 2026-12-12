// Presentational pieces of the wallet screen. Nothing here holds node state.

import { useState } from "react";

const SHANNONS = 100_000_000n;
export const EXPLORER_TX = "https://testnet.explorer.nervos.org/transaction/";

/** 123_456_000_000n -> "1,234.56 CKB" (at most two decimals, truncated). */
export function formatCkb(shannons: bigint): string {
  const neg = shannons < 0n;
  const abs = neg ? -shannons : shannons;
  const whole = (abs / SHANNONS).toLocaleString("en-US");
  const cents = (abs % SHANNONS) / 1_000_000n;
  const frac = cents === 0n ? "" : `.${cents.toString().padStart(2, "0").replace(/0$/, "")}`;
  return `${neg ? "-" : ""}${whole}${frac} CKB`;
}

export function AddressRow({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clip) return;
    clip.writeText(address).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <div className="address">
      <span className="label">Your node's testnet address</span>
      <div className="address-row">
        <code className="address-value">{address}</code>
        <button type="button" className="btn btn-secondary btn-sm" onClick={copy} aria-label="Copy address">
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

export function FaucetLink({ url }: { url: string }) {
  return (
    <a className="link" href={url} target="_blank" rel="noopener noreferrer">Get test CKB from the Nervos faucet</a>
  );
}

export function TxLink({ hash }: { hash: string }) {
  return (
    <a className="link" href={EXPLORER_TX + hash} target="_blank" rel="noopener noreferrer">
      View transaction <span className="mono">{hash.slice(0, 10)}…{hash.slice(-6)}</span>
    </a>
  );
}

/** The small turning record beside a short status line. */
export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

/** The large turning record for the long waits. Decoration only: the text beside it says what is happening. */
export function RecordLoader() {
  return (
    <div className="record-loader" aria-hidden="true">
      <span className="record" />
      <span className="tonearm" />
    </div>
  );
}

interface KeyNoticeProps {
  onExport: () => void;
  onDismiss: () => void;
  exportError: string | null;
}

export function KeyNotice({ onExport, onDismiss, exportError }: KeyNoticeProps) {
  return (
    <aside className="notice" aria-label="Wallet key notice">
      <p className="notice-text">Your wallet key lives only in this browser. Clearing site data deletes it.</p>
      {exportError && <p className="error-text" role="alert">{exportError}</p>}
      <div className="actions">
        <button type="button" className="btn btn-secondary" onClick={onExport}>Export key</button>
        <button type="button" className="btn btn-ghost" onClick={onDismiss}>Got it</button>
      </div>
    </aside>
  );
}

interface ByoPanelProps {
  enabled: boolean;
  activeUrl: string | null;
  url: string;
  token: string;
  busy: boolean;
  /** A step that must finish on the current node is running: no switching now. */
  locked: boolean;
  error: string | null;
  onToggle: (on: boolean) => void;
  onUrl: (v: string) => void;
  onToken: (v: string) => void;
  onConnect: () => void;
}

export function ByoPanel(p: ByoPanelProps) {
  return (
    <section className="byo" aria-label="Fiber node">
      <div className="byo-head">
        <span className="meta">
          {p.activeUrl ? `Using your node at ${p.activeUrl}` : "Using the in-browser node"}
        </span>
        <label className="switch">
          <input
            type="checkbox" role="switch" checked={p.enabled} aria-checked={p.enabled} disabled={p.locked}
            onChange={(e) => p.onToggle(e.target.checked)}
          />
          <span>Use my own node</span>
        </label>
      </div>
      {p.locked && <p className="help">Wait for the current step to finish before switching nodes.</p>}
      {p.enabled && (
        <form className="byo-form" onSubmit={(e) => { e.preventDefault(); p.onConnect(); }}>
          <div className="field">
            <label htmlFor="byo-url">Fiber RPC URL</label>
            <input
              id="byo-url" type="url" inputMode="url" placeholder="http://127.0.0.1:8227" autoComplete="off"
              value={p.url} onChange={(e) => p.onUrl(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="byo-token">Auth token (optional)</label>
            <input
              id="byo-token" type="password" autoComplete="off" value={p.token} onChange={(e) => p.onToken(e.target.value)}
            />
            <p className="help">The token is kept in memory only and never saved. You will re-enter it after a reload.</p>
          </div>
          <p className="help">Only use a node you run yourself: its RPC can spend its channel funds.</p>
          {p.error && <p className="error-text" role="alert">{p.error}</p>}
          <div className="actions">
            <button type="submit" className="btn btn-secondary" disabled={p.busy || p.locked || p.url.trim() === ""}>
              {p.busy ? "Connecting…" : "Connect"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
