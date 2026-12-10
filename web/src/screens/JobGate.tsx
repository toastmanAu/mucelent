// Picks the node that can learn this song's key, before the job is watched. Only the node that
// paid can: after a reload that is either this browser's node (if it still has its key) or the
// listener's own fnn, which must be reconnected (its token is never stored).

import { useEffect, useState, type FormEvent } from "react";
import type { ListenerNode } from "../fiber/ListenerNode";
import { RpcNode } from "../fiber/RpcNode";
import type { Job, ProviderEntry } from "../state/flow";
import type { RequestsDb } from "../state/requests";
import { JobScreen } from "./Job";
import { Spinner } from "./WalletParts";

export type CreateRpcNode = (url: string, token?: string) => ListenerNode;
const defaultRpc: CreateRpcNode = (url, token) => new RpcNode(url, { token });

export interface JobGateProps {
  job: Job;
  /** The in-browser node. Never started here unless this job was paid by it and its key exists. */
  browserNode: ListenerNode;
  /** The node that paid in this page session, if any: used as is. */
  liveNode: ListenerNode | null;
  createRpcNode?: CreateRpcNode;
  db: RequestsDb | null;
  entries: ProviderEntry[];
  onNewSong: () => void;
}

type Gate = { kind: "checking" } | { kind: "ok"; node: ListenerNode } | { kind: "no_key" } | { kind: "reconnect" };

function errorText(e: unknown): string {
  return e instanceof Error ? e.message.slice(0, 300) : "unknown error";
}

export function JobGate({ job, browserNode, liveNode, createRpcNode = defaultRpc, db, entries, onNewSong }: JobGateProps) {
  const [gate, setGate] = useState<Gate>(() =>
    liveNode ? { kind: "ok", node: liveNode } : job.paidVia === "byo" ? { kind: "reconnect" } : { kind: "checking" });

  // A browser-paid job: use the browser node only if it already has its key. Asking never creates
  // one; without it, this browser cannot be the node that paid.
  useEffect(() => {
    if (gate.kind !== "checking") return;
    let live = true;
    const check = browserNode.hasKey ? browserNode.hasKey() : Promise.resolve(true);
    check.then(
      (has) => { if (live) setGate(has ? { kind: "ok", node: browserNode } : { kind: "no_key" }); },
      () => { if (live) setGate({ kind: "no_key" }); },
    );
    return () => { live = false; };
  }, [gate.kind, browserNode]);

  const dismiss = () => { void db?.markDone(job.requestId).catch(() => {}); onNewSong(); };

  switch (gate.kind) {
    case "ok":
      return <JobScreen job={job} node={gate.node} db={db} entries={entries} onNewSong={onNewSong} />;
    case "checking":
      return <section className="card screen"><p className="body status"><Spinner />Finding your song…</p></section>;
    case "no_key":
      return (
        <section className="card screen" aria-labelledby="nokey-title">
          <p className="eyebrow">Your song</p>
          <h2 id="nokey-title" className="title">This browser can't unlock this song</h2>
          <p className="body">
            It was paid from an in-browser Fiber node, but this browser no longer has that node's key. Only the node that
            paid can receive the key to the song. Open Mucelent in the browser you paid from to unlock it there.
            This version of Mucelent can't restore a key backup; if you exported one, keep it safe, because it
            still controls that node and its channel funds.
          </p>
          <div className="actions">
            <button type="button" className="btn btn-primary" onClick={onNewSong}>Start a new song</button>
            <button type="button" className="btn btn-ghost" onClick={dismiss}>Dismiss</button>
          </div>
        </section>
      );
    case "reconnect":
      return <Reconnect job={job} create={createRpcNode} onNode={(node) => setGate({ kind: "ok", node })} onNewSong={onNewSong} />;
  }
}

function Reconnect({ job, create, onNode, onNewSong }: { job: Job; create: CreateRpcNode; onNode: (n: ListenerNode) => void; onNewSong: () => void }) {
  const [url, setUrl] = useState(job.byoUrl ?? "");
  const [token, setToken] = useState(""); // component state only; never stored
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const node = create(url.trim(), token || undefined);
      await node.start(); // checks the node is on CKB testnet
      setToken("");
      onNode(node);
    } catch (e) {
      setError(`Couldn't use that node: ${errorText(e)}`);
      setBusy(false);
    }
  };

  return (
    <form className="card screen" aria-labelledby="reconnect-title" onSubmit={(e) => void connect(e)}>
      <p className="eyebrow">Your song</p>
      <h2 id="reconnect-title" className="title">Reconnect your node</h2>
      <p className="body">This song was paid from your own Fiber node. Reconnect it to unlock.</p>
      <div className="field">
        <label htmlFor="byo-url">Node RPC URL</label>
        <input id="byo-url" className="input" value={url} onChange={(e) => setUrl(e.target.value)} autoComplete="off" />
      </div>
      <div className="field">
        <label htmlFor="byo-token">Token (optional, not saved)</label>
        <input id="byo-token" className="input" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="btn btn-primary" disabled={busy || url.trim() === ""}>{busy ? "Connecting…" : "Connect"}</button>
        <button type="button" className="btn btn-ghost" onClick={onNewSong}>Start a new song</button>
      </div>
    </form>
  );
}
