// A paid request, from render to unlocked song. This component owns the side effects:
//   - polls the provider's view (render progress, preview, credits, iterations);
//   - waits on the listener's OWN node for the preimage K (verified sha256(K) == hash there);
//   - with K, fetches the blob and decrypts it in memory (unlock re-checks K against the hash).
// K is never stored: it lives in this component's state only. On a reload the node is asked
// again (it persists payments). Every audio source is a blob: URL built from fetchBytes (the app
// is cross-origin isolated), and every blob URL is revoked when this screen goes away.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NoCreditsError, NotFoundError, NotSettledError, ProviderClient, TextTooLongError, type ProviderInfo, type RequestView } from "../api/provider";
import { unlock } from "../crypto/unlock";
import { sleep, type ListenerNode } from "../fiber/ListenerNode";
import { affordable, firstIteration, jobPhase, type IterAction, type Job, type KeyState, type ProviderEntry } from "../state/flow";
import type { RequestsDb } from "../state/requests";
import { useLifetime } from "./lifetime";
import { providerPeer } from "./walletMachine";
import { Progress } from "./Progress";
import { Song } from "./Song";

export const VIEW_POLL_MS = 1_500;
const KEY_RETRY_MS = 3_000;
/** After a 409 not_settled (key out, provider not yet marked settled), retry once after this. */
export const NOT_SETTLED_RETRY_MS = 3_000;
export const FINALISING_MESSAGE = "The provider is finalising your payment — try again in a few seconds.";

export interface JobScreenProps {
  job: Job;
  node: ListenerNode;
  db: RequestsDb | null;
  entries: ProviderEntry[];
  onNewSong: () => void;
  pollMs?: number;
}

export function JobScreen({ job, node, db, entries, onNewSong, pollMs = VIEW_POLL_MS }: JobScreenProps) {
  const client = useMemo(() => new ProviderClient(job.providerUrl), [job.providerUrl]);
  const entry = entries.find((e) => e.url === job.providerUrl) ?? null;
  // The provider's info: from the directory, else from the provider itself (resumed unlisted).
  const [info, setInfo] = useState<ProviderInfo | null>(entry?.info ?? null);
  const costs = info?.costs ?? null;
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
  const { lifetime, toUrl } = useLifetime();
  const fetching = useRef(new Set<string>());
  const iterating = useRef(false);

  const phase = jobPhase(view, key);
  // A row closes only when there is nothing left to come back for: the money came back, or our
  // node reports a key that doesn't match (contact the provider; nothing to unlock). An unlocked
  // song stays: its credits buy more versions, and a reload re-unlocks it from the node.
  const closed = phase === "refunded" || phase === "bad_key";
  const unlockedHere = phase === "unlocked" && fullSrc !== null;

  useEffect(() => {
    if (info) return;
    const ac = new AbortController();
    client.info(ac.signal).then(setInfo, () => {});
    return () => ac.abort();
  }, [client, info]);
  const coverEntry = useMemo<ProviderEntry | null>(
    () => entry ?? (info ? { info, url: job.providerUrl, online: true } : null), [entry, info, job.providerUrl]);

  // Hold the link to the provider's node open while this screen is: an idle link gets dropped,
  // and then the key cannot arrive and a cover payment must dial again first.
  useEffect(() => {
    if (!coverEntry) return;
    const ac = new AbortController();
    const peer = providerPeer(coverEntry.info);
    // A provider with no usable address is skipped here: paying will say so.
    if (peer) node.keepConnected(peer.pubkey, node.peerAddress(peer), ac.signal).catch(() => {});
    return () => ac.abort();
  }, [node, coverEntry]);

  // The provider's view, polled for as long as this screen is open (also after settle, so a cover
  // set that is making, or a cover being paid, shows up without a second poller).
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
    const signal = lifetime.current.signal;
    if (!url || previewSrc || fetching.current.has(url) || signal.aborted) return;
    fetching.current.add(url);
    client.fetchBytes(url, signal).then(
      (b) => { const u = toUrl(b, "audio/ogg", signal); if (u) setPreviewSrc(u); },
      () => fetching.current.delete(url),
    );
  }, [client, it0?.previewUrl, previewSrc, toUrl, lifetime]);

  // The full song: decrypted in memory once K is known and the blob is there.
  useEffect(() => {
    const url = it0?.blobUrl;
    const signal = lifetime.current.signal;
    if (key.status !== "Success" || !url || fullSrc || fetching.current.has(url) || signal.aborted) return;
    fetching.current.add(url);
    void (async () => {
      try {
        const plain = await unlock(key.preimage, job.paymentHash, await client.fetchBytes(url, signal));
        const u = toUrl(plain, "audio/ogg", signal);
        if (!u) return;
        setFullSrc(u);
        setUnlockError(null);
      } catch {
        fetching.current.delete(url);
        if (!signal.aborted) setUnlockError("Your key arrived, but the song file didn't decrypt. Retrying…");
      }
    })();
  }, [client, it0?.blobUrl, key, fullSrc, job.paymentHash, toUrl, view, lifetime]);

  // Later versions are plain audio after settle; fetch each once.
  useEffect(() => {
    const signal = lifetime.current.signal;
    for (const it of view?.iterations ?? []) {
      if (signal.aborted || it.n === 0 || !it.audioUrl || iterSrc[it.n] || fetching.current.has(it.audioUrl)) continue;
      const url = it.audioUrl;
      fetching.current.add(url);
      client.fetchBytes(url, signal).then(
        (b) => { const u = toUrl(b, "audio/ogg", signal); if (u) setIterSrc((m) => ({ ...m, [it.n]: u })); },
        () => fetching.current.delete(url),
      );
    }
  }, [client, view, iterSrc, toUrl, lifetime]);

  useEffect(() => {
    if (closed) void db?.markDone(job.requestId).catch(() => {});
  }, [closed, db, job.requestId]);
  useEffect(() => {
    if (unlockedHere) void db?.markUnlocked(job.requestId).catch(() => {});
  }, [unlockedHere, db, job.requestId]);

  const refreshView = useCallback(() => setRefresh((n) => n + 1), []);

  const iterate = async (action: IterAction, instruction?: string, retried = false): Promise<void> => {
    if (iterating.current || !view || !costs || !affordable(costs, view.creditsLeft, action, exhausted)) return;
    iterating.current = true;
    const signal = lifetime.current.signal;
    setBusy(true);
    setIterError(null);
    let retry = false;
    try {
      const r = await client.iterate(job.requestId, action, instruction ? { instruction } : {}, signal);
      setView((v) => (v ? { ...v, creditsLeft: r.creditsLeft } : v));
      setRefresh((n) => n + 1);
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof NoCreditsError) {
        setExhausted(true);
        setIterError("You've used all the credits for this song.");
      } else if (e instanceof NotSettledError) {
        // The key is out (the provider called settle) but its state has not caught up yet.
        setIterError(FINALISING_MESSAGE);
        retry = !retried;
      } else if (e instanceof TextTooLongError) {
        setIterError(`These lyrics are too long for ${name}'s song model (at most ${e.maxChars.toLocaleString("en-US")} characters of style and lyrics).`);
      } else {
        setIterError(`${name} couldn't start that version. Try again in a moment.`);
      }
    } finally {
      iterating.current = false;
      if (!signal.aborted) setBusy(retry);
    }
    if (retry) {
      try { await sleep(NOT_SETTLED_RETRY_MS, signal); } catch { return; }
      setBusy(false);
      await iterateRef.current(action, instruction, true);
    }
  };
  // The delayed retry must see the latest view/costs, not the ones captured at the first click.
  const iterateRef = useRef(iterate);
  iterateRef.current = iterate;

  if (phase === "preview" || phase === "unlocked") {
    return (
      <Song
        name={name} view={view} unlocked={phase === "unlocked"} previewSrc={previewSrc} fullSrc={fullSrc}
        unlockError={unlockError} paymentHash={job.paymentHash} songEngine={info?.songEngine} costs={costs} exhausted={exhausted} busy={busy} iterError={iterError}
        iterSrc={iterSrc} onIterate={(a, i) => void iterate(a, i)} onNewSong={onNewSong}
        cover={coverEntry ? { provider: client, node, entry: coverEntry, requestId: job.requestId, onChanged: refreshView } : null}
      />
    );
  }
  return <Progress name={name} phase={phase} view={view} viewLost={viewLost} paymentHash={job.paymentHash} onNewSong={onNewSong} onDismiss={() => { void db?.markDone(job.requestId); onNewSong(); }} />;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "the provider";
  }
}
