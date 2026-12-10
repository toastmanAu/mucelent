// A paid request, from render to unlocked song. This component owns the side effects:
//   - polls the provider's view (render progress, preview, credits, iterations);
//   - waits on the listener's OWN node for the preimage K (verified sha256(K) == hash there);
//   - with K, fetches the blob and decrypts it in memory (unlock re-checks K against the hash).
// K is never stored: it lives in this component's state only. On a reload the node is asked
// again (it persists payments). Every audio source is a blob: URL built from fetchBytes (the app
// is cross-origin isolated), and every blob URL is revoked when this screen goes away.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NoCreditsError, NotFoundError, ProviderClient, type RequestView } from "../api/provider";
import { unlock } from "../crypto/unlock";
import { sleep, type ListenerNode } from "../fiber/ListenerNode";
import { affordable, firstIteration, jobPhase, type IterAction, type Job, type KeyState, type ProviderEntry } from "../state/flow";
import type { RequestsDb } from "../state/requests";
import { Progress } from "./Progress";
import { Song } from "./Song";

export const VIEW_POLL_MS = 1_500;
const KEY_RETRY_MS = 3_000;

export interface JobScreenProps {
  job: Job;
  node: ListenerNode;
  db: RequestsDb | null;
  entries: ProviderEntry[];
  onNewSong: () => void;
  pollMs?: number;
}

/** Object URLs for this screen; all revoked on unmount. */
function useBlobUrls() {
  const urls = useRef<string[]>([]);
  useEffect(() => () => { for (const u of urls.current) URL.revokeObjectURL(u); urls.current = []; }, []);
  return useCallback((bytes: Uint8Array, type: string) => {
    const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
    urls.current.push(u);
    return u;
  }, []);
}

export function JobScreen({ job, node, db, entries, onNewSong, pollMs = VIEW_POLL_MS }: JobScreenProps) {
  const client = useMemo(() => new ProviderClient(job.providerUrl), [job.providerUrl]);
  const entry = entries.find((e) => e.url === job.providerUrl) ?? null;
  const [costs, setCosts] = useState<Record<string, number> | null>(entry?.info.costs ?? null);
  const name = entry?.info.name ?? hostOf(job.providerUrl);

  const [view, setView] = useState<RequestView | null>(null);
  const [viewLost, setViewLost] = useState(false);
  const [key, setKey] = useState<KeyState>({ status: "waiting" });
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [fullSrc, setFullSrc] = useState<string | null>(null);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [iterSrc, setIterSrc] = useState<Record<number, string>>({});
  const [exhausted, setExhausted] = useState(false);
  const [iterError, setIterError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const toUrl = useBlobUrls();
  const fetching = useRef(new Set<string>());

  const phase = jobPhase(view, key);
  const done = phase === "refunded" || (phase === "unlocked" && fullSrc !== null);

  // Costs: from the directory, else from the provider itself (resumed with the provider unlisted).
  useEffect(() => {
    if (costs) return;
    const ac = new AbortController();
    client.info(ac.signal).then((i) => setCosts(i.costs), () => {});
    return () => ac.abort();
  }, [client, costs]);

  // The provider's view, polled while this screen is open.
  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      for (;;) {
        try {
          const v = await client.getRequest(job.requestId, ac.signal);
          setView(v);
          setViewLost(false);
        } catch (e) {
          if (ac.signal.aborted) return;
          if (e instanceof NotFoundError) setViewLost(true);
        }
        try { await sleep(pollMs, ac.signal); } catch { return; }
      }
    })();
    return () => ac.abort();
  }, [client, job.requestId, pollMs, refresh]);

  // The key, from our own node. Unexpected local errors retry: the payment may still be live.
  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      for (;;) {
        try {
          const r = await node.waitPreimage(job.paymentHash, ac.signal);
          if (!ac.signal.aborted) setKey(r);
          return;
        } catch {
          if (ac.signal.aborted) return;
          try { await sleep(KEY_RETRY_MS, ac.signal); } catch { return; }
        }
      }
    })();
    return () => ac.abort();
  }, [node, job.paymentHash]);

  const it0 = view ? firstIteration(view) : undefined;

  // The preview, before the key (it plays while the provider releases it).
  useEffect(() => {
    const url = it0?.previewUrl;
    if (!url || previewSrc || fetching.current.has(url)) return;
    fetching.current.add(url);
    client.fetchBytes(url).then((b) => setPreviewSrc(toUrl(b, "audio/ogg")), () => fetching.current.delete(url));
  }, [client, it0?.previewUrl, previewSrc, toUrl]);

  // The full song: decrypted in memory once K is known and the blob is there.
  useEffect(() => {
    const url = it0?.blobUrl;
    if (key.status !== "Success" || !url || fullSrc || fetching.current.has(url)) return;
    fetching.current.add(url);
    void (async () => {
      try {
        const plain = await unlock(key.preimage, job.paymentHash, await client.fetchBytes(url));
        setFullSrc(toUrl(plain, "audio/ogg"));
        setUnlockError(null);
      } catch {
        fetching.current.delete(url);
        setUnlockError("Your key arrived, but the song file didn't decrypt. Retrying…");
      }
    })();
  }, [client, it0?.blobUrl, key, fullSrc, job.paymentHash, toUrl, view]);

  // Later versions are plain audio after settle; fetch each once.
  useEffect(() => {
    for (const it of view?.iterations ?? []) {
      if (it.n === 0 || !it.audioUrl || iterSrc[it.n] || fetching.current.has(it.audioUrl)) continue;
      const url = it.audioUrl;
      fetching.current.add(url);
      client.fetchBytes(url).then(
        (b) => setIterSrc((m) => ({ ...m, [it.n]: toUrl(b, "audio/ogg") })),
        () => fetching.current.delete(url),
      );
    }
  }, [client, view, iterSrc, toUrl]);

  // Finished (unlocked, or refunded): no longer resumed on the next visit.
  useEffect(() => {
    if (done) void db?.markDone(job.requestId).catch(() => {});
  }, [done, db, job.requestId]);

  const iterate = async (action: IterAction, instruction?: string) => {
    if (busy || !view || !costs || !affordable(costs, view.creditsLeft, action, exhausted)) return;
    setBusy(true);
    setIterError(null);
    try {
      const r = await client.iterate(job.requestId, action, instruction ? { instruction } : {});
      setView((v) => (v ? { ...v, creditsLeft: r.creditsLeft } : v));
      setRefresh((n) => n + 1);
    } catch (e) {
      if (e instanceof NoCreditsError) {
        setExhausted(true);
        setIterError("You've used all the credits for this song.");
      } else {
        setIterError(`${name} couldn't start that version. Try again in a moment.`);
      }
    } finally {
      setBusy(false);
    }
  };

  if (phase === "preview" || phase === "unlocked") {
    return (
      <Song
        name={name} view={view} unlocked={phase === "unlocked"} previewSrc={previewSrc} fullSrc={fullSrc}
        unlockError={unlockError} costs={costs} exhausted={exhausted} busy={busy} iterError={iterError}
        iterSrc={iterSrc} onIterate={(a, i) => void iterate(a, i)} onNewSong={onNewSong}
      />
    );
  }
  return <Progress name={name} phase={phase} view={view} viewLost={viewLost} onNewSong={onNewSong} onDismiss={() => { void db?.markDone(job.requestId); onNewSong(); }} />;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "the provider";
  }
}
