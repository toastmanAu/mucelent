// The listener flow: Idea -> Draft -> Providers -> Wallet -> Pay -> Progress -> Song.
// Which screen comes next, and every money or resume rule, is pure logic in state/flow.ts;
// this file holds the flow's data and wires the screens together.

import { useCallback, useEffect, useMemo, useState } from "react";
import { type Kind } from "./api/provider";
import type { ListenerNode } from "./fiber/ListenerNode";
import { Draft, type DraftText } from "./screens/Draft";
import { Idea } from "./screens/Idea";
import { JobScreen } from "./screens/Job";
import { Pay } from "./screens/Pay";
import { Providers } from "./screens/Providers";
import { Resume } from "./screens/Resume";
import { Wallet } from "./screens/Wallet";
import { draftProvider, parseDirectory, startScreen, type Job, type ProviderEntry, type Screen } from "./state/flow";
import { RequestsDb } from "./state/requests";
import "./screens/Flow.css";

export function Footer() {
  return (
    <footer className="footer">
      <a href="https://stability.ai/" target="_blank" rel="noopener noreferrer">Powered by Stability AI</a>
      {" · "}
      <span>YuE2 by M-A-P (CC BY-NC 4.0)</span>
    </footer>
  );
}

export type Directory = { status: "loading" } | { status: "ok"; entries: ProviderEntry[] } | { status: "error" };

export interface AppProps {
  /** The in-browser node (BrowserNode in the app, the e2e node under `vite --mode e2e`). */
  node: ListenerNode;
  fetchImpl?: typeof fetch;
  openDb?: () => Promise<RequestsDb>;
}

const defaultOpenDb = () => RequestsDb.open();

export function App({ node, fetchImpl, openDb = defaultOpenDb }: AppProps) {
  const [directory, setDirectory] = useState<Directory>({ status: "loading" });
  const [db, setDb] = useState<RequestsDb | null>(null);
  const [screen, setScreen] = useState<Screen | null>(null);

  const [idea, setIdea] = useState("");
  const [kind, setKind] = useState<Kind>("song");
  const [draft, setDraft] = useState<DraftText | null>(null);
  const [chosen, setChosen] = useState<ProviderEntry | null>(null);
  const [payNode, setPayNode] = useState<ListenerNode | null>(null);
  const [queueFull, setQueueFull] = useState<ReadonlySet<string>>(() => new Set());

  // The provider directory.
  useEffect(() => {
    const ac = new AbortController();
    const doFetch = fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    doFetch("/api/providers", { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((list: unknown) => { if (!ac.signal.aborted) setDirectory({ status: "ok", entries: parseDirectory(list) }); })
      .catch(() => { if (!ac.signal.aborted) setDirectory({ status: "error" }); });
    return () => ac.abort();
  }, [fetchImpl]);

  // Open requests: every one resumes at Progress (several: a short list first).
  useEffect(() => {
    let live = true;
    let opened: RequestsDb | null = null;
    openDb()
      .then(async (d) => {
        opened = d;
        const open = await d.listOpen();
        if (!live) return d.close();
        setDb(d);
        setScreen(startScreen(open));
      })
      .catch(() => { if (live) setScreen({ kind: "idea" }); }); // no storage: the flow still works, without resume
    return () => { live = false; opened?.close(); };
  }, [openDb]);

  const entries = directory.status === "ok" ? directory.entries : [];
  const drafter = useMemo(() => draftProvider(entries, kind), [entries, kind]);

  const newSong = useCallback(() => {
    setDraft(null);
    setChosen(null);
    setPayNode(null);
    setScreen({ kind: "idea" });
  }, []);

  const view = () => {
    if (screen === null) return <p className="lead">Loading…</p>;
    switch (screen.kind) {
      case "idea":
        return (
          <Idea
            idea={idea} kind={kind} directory={directory} drafter={drafter}
            onIdea={setIdea} onKind={setKind}
            onDrafted={(d) => { setDraft(d); setScreen({ kind: "draft" }); }}
          />
        );
      case "draft":
        if (!draft || !drafter) return null;
        return (
          <Draft
            idea={idea} kind={kind} draft={draft} drafter={drafter}
            onChange={setDraft} onBack={() => setScreen({ kind: "idea" })} onNext={() => setScreen({ kind: "providers" })}
          />
        );
      case "providers":
        return (
          <Providers
            entries={entries} kind={kind} queueFull={queueFull}
            onBack={() => setScreen({ kind: "draft" })}
            onChoose={(e) => { setChosen(e); setPayNode(null); setScreen({ kind: "wallet" }); }}
          />
        );
      case "wallet":
        if (!chosen) return null;
        return (
          <>
            <Wallet provider={chosen.info} node={node} onReady={(n) => { setPayNode(n); setScreen({ kind: "pay" }); }} />
            <div className="back-row"><button type="button" className="btn btn-ghost btn-sm" onClick={() => setScreen({ kind: "providers" })}>Back to providers</button></div>
          </>
        );
      case "pay":
        if (!chosen || !payNode || !draft) return null;
        return (
          <Pay
            entry={chosen} node={payNode} db={db} request={{ idea, kind, lyrics: kind === "song" ? draft.lyrics : "", style: draft.style }}
            onPaid={(job: Job) => setScreen({ kind: "job", job })}
            onQueueFull={(url) => { setQueueFull((s) => new Set([...s, url])); setScreen({ kind: "providers" }); }}
            onBack={() => setScreen({ kind: "providers" })}
          />
        );
      case "job":
        return <JobScreen key={screen.job.requestId} job={screen.job} node={payNode ?? node} db={db} entries={entries} onNewSong={newSong} />;
      case "resume":
        return <Resume jobs={screen.jobs} entries={entries} onOpen={(job) => setScreen({ kind: "job", job })} onNewSong={newSong} />;
    }
  };

  return (
    <div className="shell">
      <header className="header"><h1 className="brand">Mucelent</h1></header>
      <main className="main"><div className="flow">{view()}</div></main>
      <Footer />
    </div>
  );
}
