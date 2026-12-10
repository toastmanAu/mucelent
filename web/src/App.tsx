import { useEffect, useState } from "react";
import { parseInfo, type ProviderInfo } from "./api/provider";
import { BrowserNode } from "./fiber/BrowserNode";
import type { ListenerNode } from "./fiber/ListenerNode";
import { Wallet } from "./screens/Wallet";

export function Footer() {
  return (
    <footer className="footer">
      <a href="https://stability.ai/" target="_blank" rel="noopener noreferrer">Powered by Stability AI</a>
      {" · "}
      <span>YuE2 by M-A-P (CC BY-NC 4.0)</span>
    </footer>
  );
}

/** The first online provider from the site's directory that parses cleanly, or null. */
export function firstOnlineProvider(list: unknown): ProviderInfo | null {
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null || (entry as { online?: unknown }).online !== true) continue;
    try {
      return parseInfo(entry);
    } catch { /* malformed entry: skip */ }
  }
  return null;
}

type ProviderLoad = { status: "loading" } | { status: "none" } | { status: "ok"; provider: ProviderInfo };

// Minimal wiring for Task 15; Task 16 replaces this with the full listener flow.
export function App({ fetchImpl }: { fetchImpl?: typeof fetch } = {}) {
  const [load, setLoad] = useState<ProviderLoad>({ status: "loading" });
  // Constructing a BrowserNode does nothing; fiber-js loads only when the wallet starts it.
  const [node] = useState<ListenerNode>(() => new BrowserNode());

  useEffect(() => {
    const ac = new AbortController();
    const doFetch = fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    doFetch("/api/providers", { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((list: unknown) => {
        if (ac.signal.aborted) return;
        const provider = firstOnlineProvider(list);
        setLoad(provider ? { status: "ok", provider } : { status: "none" });
      })
      .catch(() => { if (!ac.signal.aborted) setLoad({ status: "none" }); });
    return () => ac.abort();
  }, [fetchImpl]);

  return (
    <div className="shell">
      <header className="header"><h1 className="brand">Mucelent</h1></header>
      <main className="main">
        {load.status === "loading" && <p className="lead">Finding a provider…</p>}
        {load.status === "none" && <p className="lead">No provider is online right now. Try again in a minute.</p>}
        {load.status === "ok" && <Wallet provider={load.provider} node={node} onReady={() => {}} />}
      </main>
      <Footer />
    </div>
  );
}
