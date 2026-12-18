// The listener flow: Idea -> Draft -> Providers -> Wallet -> Pay -> Progress -> Song.
// Which screen comes next, and every money or resume rule, is pure logic in state/flow.ts;
// this file holds the flow's data and wires the screens together.

import { RecordLoader } from "./screens/WalletParts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Kind } from "./api/provider";
import type { ListenerNode } from "./fiber/ListenerNode";
import { RpcNode } from "./fiber/RpcNode";
import { Draft, type DraftText } from "./screens/Draft";
import { Hero } from "./screens/Hero";
import { Idea } from "./screens/Idea";
import { JobGate, type CreateRpcNode } from "./screens/JobGate";
import { Pay } from "./screens/Pay";
import { Providers } from "./screens/Providers";
import { Resume } from "./screens/Resume";
import { Wallet } from "./screens/Wallet";
import { DEFAULT_INSTRUMENTAL_SECONDS, draftProvider, parseDirectory, startScreen, type Job, type ProviderEntry, type Screen } from "./state/flow";
import { RequestsDb } from "./state/requests";
import "./screens/Flow.css";
import { AceMusicLink } from "./credits";

export function Footer() {
  // One line per job, so a listener can tell which model made what. The Stable Audio and ACE
  // credits are licence requirements (see credits.tsx and NOTICE); keep their wording.
  return (
    <footer className="footer">
      <span>Lyrics: Qwen</span>
      {" · "}
      <span>Songs: YuE2 by M-A-P (CC BY-NC 4.0) or <AceMusicLink /> v1 Flash, depending on the studio</span>
      {" · "}
      <span>Instrumentals: Stable Audio 3, <a href="https://stability.ai/" target="_blank" rel="noopener noreferrer">Powered by Stability AI</a></span>
      {" · "}
      <span>Cover art: FLUX.2 klein by Black Forest Labs</span>
    </footer>
  );
}

export type Directory = { status: "loading" } | { status: "ok"; entries: ProviderEntry[] } | { status: "error" };

export interface AppProps {
  /** The in-browser node (BrowserNode in the app, the e2e node under `vite --mode e2e`). */
  node: ListenerNode;
  fetchImpl?: typeof fetch;
  openDb?: () => Promise<RequestsDb>;
  /** Builds a bring-your-own node (tests inject a fake); defaults to RpcNode. */
  createRpcNode?: CreateRpcNode;
}

const defaultOpenDb = () => RequestsDb.open();

export function App({ node, fetchImpl, openDb = defaultOpenDb, createRpcNode }: AppProps) {
  const [directory, setDirectory] = useState<Directory>({ status: "loading" });
  const [db, setDb] = useState<RequestsDb | null>(null);
  const [screen, setScreen] = useState<Screen | null>(null);

  const [idea, setIdea] = useState("");
  const [kind, setKind] = useState<Kind>("song");
  const [seconds, setSeconds] = useState<number>(DEFAULT_INSTRUMENTAL_SECONDS); // an instrumental's length
  const [preset, setPreset] = useState(""); // style preset id; "" = the model picks the style
  const [draft, setDraft] = useState<DraftText | null>(null);
  const [draftBy, setDraftBy] = useState<ProviderEntry | null>(null);
  const [chosen, setChosen] = useState<ProviderEntry | null>(null);
  const [payNode, setPayNode] = useState<ListenerNode | null>(null);
  const [queueFull, setQueueFull] = useState<ReadonlySet<string>>(() => new Set());
  // Providers that answered draft_limit for this browser session.
  const [draftLimited, setDraftLimited] = useState<ReadonlySet<string>>(() => new Set());
  // The node that paid the job on screen, in this page session (null after a reload: JobGate decides).
  const [jobNode, setJobNode] = useState<ListenerNode | null>(null);
  // How many songs "Your songs" lists (open rows), refreshed on every screen change.
  const [songCount, setSongCount] = useState(0);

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

  useEffect(() => {
    if (!db) return;
    let live = true;
    db.listOpen().then((rows) => { if (live) setSongCount(rows.length); }, () => {});
    return () => { live = false; };
  }, [db, screen]);

  const showSongs = useCallback(async () => {
    if (!db) return;
    const s = startScreen(await db.listOpen().catch(() => []));
    setJobNode(null);
    setScreen(s.kind === "job" ? { kind: "resume", jobs: [s.job] } : s);
  }, [db]);

  const entries = directory.status === "ok" ? directory.entries : [];
  const drafter = useMemo(() => draftProvider(entries, kind, draftLimited), [entries, kind, draftLimited]);
  const limitDrafts = useCallback((url: string) => setDraftLimited((s) => new Set([...s, url])), []);
  // A stable request object: Pay's prepare effect must not see a "new" request on every render.
  const lyrics = draft?.lyrics ?? "";
  const style = draft?.style ?? "";
  const request = useMemo(() => ({ idea, kind, lyrics: kind === "song" ? lyrics : "", style, ...(kind === "instrumental" ? { seconds } : {}) }), [idea, kind, lyrics, style, seconds]);

  const newSong = useCallback(() => {
    setDraft(null);
    setChosen(null);
    setPayNode(null);
    setJobNode(null);
    setScreen({ kind: "idea" });
  }, []);

  const view = () => {
    if (screen === null) return <div className="boot" role="status"><RecordLoader /><p className="lead">Loading Mucelent…</p></div>;
    switch (screen.kind) {
      case "idea":
        return (
          <>
          <Hero />
          <Idea
            idea={idea} kind={kind} preset={preset} seconds={seconds} onSeconds={setSeconds} directory={directory} drafter={drafter}
            allLimited={drafter === null && draftProvider(entries, kind) !== null}
            onIdea={setIdea} onKind={setKind} onPreset={setPreset} onLimit={limitDrafts}
            onDrafted={(d, by) => { setDraft(d); setDraftBy(by); setScreen({ kind: "draft" }); }}
          />
          </>
        );
      case "draft":
        if (!draft || !draftBy) return null;
        return (
          <Draft
            idea={idea} kind={kind} preset={preset} seconds={seconds} draft={draft} draftBy={draftBy} drafter={drafter}
            onChange={(d, by) => { setDraft(d); if (by) setDraftBy(by); }} onLimit={limitDrafts} onBack={() => setScreen({ kind: "idea" })} onNext={() => setScreen({ kind: "providers" })}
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
            entry={chosen} node={payNode} db={db} request={request}
            paidVia={payNode === node ? "browser" : "byo"} byoUrl={payNode instanceof RpcNode ? payNode.url : null}
            onPaid={(job: Job) => { setJobNode(payNode); setScreen({ kind: "job", job }); }}
            onQueueFull={(url) => { setQueueFull((s) => new Set([...s, url])); setScreen({ kind: "providers" }); }}
            onBack={() => setScreen({ kind: "providers" })}
          />
        );
      case "job":
        return (
          <JobGate
            key={screen.job.requestId} job={screen.job} browserNode={node} liveNode={jobNode}
            createRpcNode={createRpcNode} db={db} entries={entries} onNewSong={newSong}
          />
        );
      case "resume":
        return (
          <Resume
            jobs={screen.jobs} entries={entries} onNewSong={newSong}
            onOpen={(job) => { setJobNode(null); setScreen({ kind: "job", job }); }}
            onRemove={(job) => {
              void (async () => {
                await db?.markDone(job.requestId).catch(() => {});
                const left = screen.jobs.filter((j) => j.requestId !== job.requestId);
                setScreen(left.length === 0 ? { kind: "idea" } : { kind: "resume", jobs: left });
              })();
            }}
          />
        );
    }
  };

  return (
    <div className="shell">
      <header className="header">
        <h1 className="brand">Mucelent</h1>
        {songCount > 0 && screen?.kind !== "resume" && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void showSongs()}>{`Your songs (${songCount})`}</button>
        )}
      </header>
      <main className="main"><div className="flow">{view()}</div></main>
      <Footer />
    </div>
  );
}
