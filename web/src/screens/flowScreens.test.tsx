import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeFiberStore, FakeNode } from "../fiber/FakeNode";
import type { NodeTiming } from "../fiber/ListenerNode";
import { parseDirectory, type Job, type ProviderEntry } from "../state/flow";
import { RequestsDb } from "../state/requests";
import { JobScreen } from "./Job";
import { JobGate } from "./JobGate";
import { Draft } from "./Draft";
import { Idea, draftErrorMessage } from "./Idea";
import { DraftFailedError, DraftTimeoutError, OpenLimitError, ProviderBusyError, ProviderHttpError, TextTooLongError } from "../api/provider";
import { createErrorMessage, Pay } from "./Pay";
import { creditTable, Providers } from "./Providers";
import { Song } from "./Song";
import { presetById, STYLE_GROUPS, styleFor } from "../state/stylePresets";

const FAST: Partial<NodeTiming> = { pollMs: 2, maxBackoffMs: 10, channelReadyTimeoutMs: 2_000, peerConnectTimeoutMs: 500 };
const H = "0x" + "ab".repeat(32);
const PEER = "02" + "11".repeat(32);
const WS = "/ip4/127.0.0.1/tcp/8230/ws/p2p/QmFakePeerAxphaxzzzzzzzzzzzzzzzzzzzzzzzzzz";
const BASE = "https://p.example";

const RAW_ENTRY = {
  id: "a", name: "Night Owl Studio", price_shannons: 2e9, allowance: 10, costs: { song: 3, instrumental: 2, lyrics: 1 },
  kinds: ["song"], fnn_pubkey: PEER, fnn_ws_addr: WS, queue_eta_s: 60, url: BASE, online: true,
};
const entry: ProviderEntry = parseDirectory([RAW_ENTRY])[0]!;
const request = { idea: "an idea", kind: "song" as const, lyrics: "la la", style: "pop" };

let dbN = 0;
const openDb = () => RequestsDb.open(`flow-screens-${dbN++}`);
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

/** A provider that answers POST /requests with an invoice the fake node can decode. */
function stubProvider(store: FakeFiberStore) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === `${BASE}/requests` && init?.method === "POST") {
      return json({ id: "r1", invoice_address: store.invoice(H), payment_hash: H, amount_shannons: 2e9 });
    }
    return json({ reason: "not_found" }, 404);
  });
  vi.stubGlobal("fetch", fetchFn);
  return calls;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Pay", () => {
  it("closes the saved row when openChannel fails before anything is sent", async () => {
    const store = new FakeFiberStore({ balanceShannons: 0n }); // openChannel: InsufficientFundsError
    stubProvider(store);
    const db = await openDb();
    const save = vi.spyOn(db, "save");
    render(<Pay entry={entry} node={new FakeNode(store, FAST)} paidVia="browser" byoUrl={null} db={db} request={request}
      onPaid={() => {}} onQueueFull={() => {}} onBack={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pay 20 CKB" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(save).toHaveBeenCalledTimes(1); // the row did exist…
    expect(await db.listOpen()).toEqual([]); // …and is closed, so a reload never resumes it
    expect(store.calls.some((c) => c.method === "send_payment")).toBe(false);
    db.close();
  });

  it("Back after a pre-send refusal leaves no open row", async () => {
    const store = new FakeFiberStore({ balanceShannons: 0n });
    stubProvider(store);
    const db = await openDb();
    const onBack = vi.fn();
    render(<Pay entry={entry} node={new FakeNode(store, FAST)} paidVia="browser" byoUrl={null} db={db} request={request}
      onPaid={() => {}} onQueueFull={() => {}} onBack={onBack} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pay 20 CKB" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pick another provider" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(await db.listOpen()).toEqual([]);
    db.close();
  });

  it("a re-render while paying never brings the Pay button back, and pays once", async () => {
    const store = new FakeFiberStore({ balanceShannons: 10_000n * 100_000_000n });
    store.reachable.set(WS, PEER);
    stubProvider(store);
    const node = new FakeNode(store, FAST);
    const gate = deferred<void>();
    const open = node.openChannel.bind(node);
    node.openChannel = async (...a) => { await gate.promise; return open(...a); };
    const db = await openDb();
    const onPaid = vi.fn();
    const props = { entry, node, paidVia: "byo" as const, byoUrl: "http://127.0.0.1:8227", db, onPaid, onQueueFull: () => {}, onBack: () => {} };
    const { rerender } = render(<Pay {...props} request={{ ...request }} />);
    const button = await screen.findByRole("button", { name: "Pay 20 CKB" });
    fireEvent.click(button);
    fireEvent.click(button); // a double click on the same element
    expect(await screen.findByText(/Connecting to Night Owl Studio/)).toBeTruthy();
    rerender(<Pay {...props} request={{ ...request }} />); // a parent re-render with a new literal
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByRole("button", { name: "Pay 20 CKB" })).toBeNull();
    gate.resolve();
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    expect(store.calls.filter((c) => c.method === "send_payment")).toHaveLength(1);
    expect(onPaid.mock.calls[0]![0]).toMatchObject({ paidVia: "byo", byoUrl: "http://127.0.0.1:8227" });
    expect((await db.listOpen())[0]).toMatchObject({ requestId: "r1", paidVia: "byo", byoUrl: "http://127.0.0.1:8227" });
    db.close();
  });
});

const job = (extra: Partial<Job> = {}): Job => ({ providerUrl: BASE, requestId: "r1", paymentHash: H, paidVia: "browser", byoUrl: null, ...extra });

describe("JobGate", () => {
  beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => json({ reason: "not_found" }, 404))); });

  it("a BYO-paid song asks to reconnect that node and never touches the browser node", async () => {
    const browser = new FakeFiberStore();
    const byoStore = new FakeFiberStore();
    const created: { url: string; token?: string }[] = [];
    const createRpcNode = (url: string, token?: string) => { created.push({ url, token }); return new FakeNode(byoStore, FAST); };
    render(<JobGate job={job({ paidVia: "byo", byoUrl: "http://127.0.0.1:8227" })} browserNode={new FakeNode(browser, FAST)}
      liveNode={null} createRpcNode={createRpcNode} db={null} entries={[entry]} onNewSong={() => {}} />);
    expect(screen.getByText("This song was paid from your own Fiber node. Reconnect it to unlock.")).toBeTruthy();
    expect((screen.getByLabelText("Node RPC URL") as HTMLInputElement).value).toBe("http://127.0.0.1:8227");
    fireEvent.change(screen.getByLabelText("Token (optional, not saved)"), { target: { value: "biscuit" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(byoStore.calls.some((c) => c.method === "get_payment")).toBe(true));
    expect(created).toEqual([{ url: "http://127.0.0.1:8227", token: "biscuit" }]);
    expect(browser.calls).toEqual([]);
  });

  it("a browser-paid song with no stored key explains, and never starts the browser node", async () => {
    const browser = new FakeFiberStore();
    browser.hasKey = false;
    render(<JobGate job={job()} browserNode={new FakeNode(browser, FAST)} liveNode={null} db={null} entries={[entry]} onNewSong={() => {}} />);
    expect(await screen.findByRole("heading", { name: "This browser can't unlock this song" })).toBeTruthy();
    // No restore form exists in this version: the copy must not promise one.
    expect(screen.queryByText(/restore it in/)).toBeNull();
    expect(screen.getByText(/This version of Mucelent can't restore a key backup/)).toBeTruthy();
    expect(browser.calls).toEqual([]);
  });

  it("an open song holds the link to its provider: it dials when the peer is not connected", async () => {
    const browser = new FakeFiberStore();
    const { unmount } = render(<JobGate job={job()} browserNode={new FakeNode(browser, FAST)} liveNode={null} db={null} entries={[entry]} onNewSong={() => {}} />);
    await waitFor(() => expect(browser.calls.some((c) => c.method === "connect_peer")).toBe(true));
    unmount();
  });

  it("a browser-paid song with its key watches the browser node", async () => {
    const browser = new FakeFiberStore();
    render(<JobGate job={job()} browserNode={new FakeNode(browser, FAST)} liveNode={null} db={null} entries={[entry]} onNewSong={() => {}} />);
    await waitFor(() => expect(browser.calls.some((c) => c.method === "get_payment")).toBe(true));
  });
});

describe("JobScreen media", () => {
  it("aborts an in-flight media fetch on unmount and never makes a URL for it", async () => {
    const createObjectURL = vi.fn(() => "blob:x");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const file = deferred<Response>();
    let fileSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/requests/r1")) {
        return json({ state: "ready", credits_left: 10, queue_position: null, eta_s: null, iterations: [{
          n: 0, kind: "song", lyrics: "", style: "pop", preview_url: "/files/" + "a".repeat(32) + "-0-preview.ogg",
          blob_url: null, audio_url: null, pending: true, failed: false }] });
      }
      fileSignal = init?.signal ?? undefined;
      return file.promise;
    }));
    const { unmount } = render(<JobScreen job={job()} node={new FakeNode(new FakeFiberStore(), FAST)} db={null} entries={[entry]} onNewSong={() => {}} />);
    await waitFor(() => expect(fileSignal).toBeDefined());
    unmount();
    expect(fileSignal!.aborted).toBe(true);
    file.resolve(new Response(new Uint8Array([1, 2, 3])));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});

describe("draft limit", () => {
  it("a draft_limit answer (by type, not message) skips that provider and says why", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ reason: "draft_limit" }, 429)));
    const onLimit = vi.fn();
    render(<Draft idea="x" kind="song" draft={{ lyrics: "l", style: "s" }} draftBy={entry} drafter={entry}
      onChange={() => {}} onLimit={onLimit} onBack={() => {}} onNext={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Redraft" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Free drafts are limited to 6 an hour with each provider — choose another provider or continue with these lyrics.");
    expect(onLimit).toHaveBeenCalledWith(BASE);
    // No per-song count is claimed; the provider doesn't report one.
    expect(screen.queryByText(/left\)/)).toBeNull();
  });

  it("Idea disables writing a draft once every provider for the kind is out of drafts", () => {
    render(<Idea idea="x" kind="song" directory={{ status: "ok", entries: [entry] }} drafter={null} allLimited
      onIdea={() => {}} onKind={() => {}} onDrafted={() => {}} onLimit={() => {}} />);
    expect((screen.getByRole("button", { name: "Write the draft" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/limited to 6 an hour/)).toBeTruthy();
    expect(screen.queryByText(/No provider is online/)).toBeNull();
  });
});

describe("drafts after unmount", () => {
  // Drafts can take up to ~110 s now: a late answer must not land on a screen the listener left.
  function lateDraft() {
    const answer = deferred<Response>();
    // Ignores the abort signal on purpose: only the screen's own guard can stop the update.
    vi.stubGlobal("fetch", vi.fn(() => answer.promise));
    return answer;
  }

  it("Idea: unmounting mid-draft, then the answer arriving, calls nothing", async () => {
    const answer = lateDraft();
    const onDrafted = vi.fn();
    const onLimit = vi.fn();
    const { unmount } = render(<Idea idea="rain" kind="song" directory={{ status: "ok", entries: [entry] }} drafter={entry}
      allLimited={false} onIdea={() => {}} onKind={() => {}} onDrafted={onDrafted} onLimit={onLimit} />);
    fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    unmount();
    answer.resolve(json({ lyrics: "[verse]\nlate", style: "late" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(onDrafted).not.toHaveBeenCalled();
    expect(onLimit).not.toHaveBeenCalled();
  });

  it("Draft: unmounting mid-redraft, then the answer arriving, does not overwrite the lyrics", async () => {
    const answer = lateDraft();
    const onChange = vi.fn();
    const onLimit = vi.fn();
    const { unmount } = render(<Draft idea="x" kind="song" draft={{ lyrics: "edited", style: "s" }} draftBy={entry}
      drafter={entry} onChange={onChange} onLimit={onLimit} onBack={() => {}} onNext={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Redraft" }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    unmount();
    answer.resolve(json({ lyrics: "[verse]\nlate", style: "late" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(onChange).not.toHaveBeenCalled();
    expect(onLimit).not.toHaveBeenCalled();
  });
});

describe("draft timeout copy", () => {
  const TIMED_OUT = "Night Owl Studio took too long to write the draft. This draft wasn't counted — try again.";
  it("the provider's 504, an edge 524/502/504 and our own timeout all say the draft wasn't counted", () => {
    const own = Object.assign(new Error("provider request timed out after 110000 ms"), { name: "TimeoutError" });
    for (const e of [new DraftTimeoutError(), new ProviderHttpError(524), new ProviderHttpError(502),
      new ProviderHttpError(504), own]) {
      expect(draftErrorMessage(e, "Night Owl Studio")).toBe(TIMED_OUT);
    }
  });
  it("a provider-reported failure or a busy provider is handed back, and says so", () => {
    expect(draftErrorMessage(new DraftFailedError(), "Night Owl Studio")).toBe(
      "Night Owl Studio couldn't write a draft right now. This draft wasn't counted — try again in a moment.");
    expect(draftErrorMessage(new ProviderBusyError(), "Night Owl Studio")).toBe(
      "Night Owl Studio is busy with paid songs, so free drafts are paused. This draft wasn't counted — try again in a few minutes.");
  });
});

describe("invoice refusal copy", () => {
  it("text over an engine's limit says how long it may be and what to do", () => {
    expect(createErrorMessage(new TextTooLongError(4096), "Loop Garage")).toEqual({ ok: false, queueFull: false,
      message: "Loop Garage's song model takes at most 4,096 characters of style and lyrics. Shorten the lyrics, or pick another provider." });
  });
  it("a per-client open-invoice limit tells the listener what to do", () => {
    const m = createErrorMessage(new OpenLimitError(), "Night Owl Studio");
    expect(m).toEqual({ ok: false, queueFull: false,
      message: "You already have unpaid invoices open with Night Owl Studio. Pay one, or wait about 10 minutes for them to lapse." });
  });
});

describe("provider cards", () => {
  it("show the credit table and say the payment is held, not taken, until the song is ready", () => {
    render(<Providers entries={[entry]} kind="song" queueFull={new Set()} onChoose={() => {}} onBack={() => {}} />);
    expect(screen.getByText("10 credits: song 3 · instrumental 2 · lyrics 1")).toBeTruthy();
    expect(screen.getByText(/your payment is held until your song is ready/)).toBeTruthy();
    expect(screen.queryByText(/only when your song is ready/)).toBeNull();
  });
  it("an ACE provider's card credits ACE Music with a link; a YuE2 card names YuE2", () => {
    const ace = parseDirectory([{ ...RAW_ENTRY, id: "b", name: "Loop Garage", url: "https://b.example", song_engine: "ace" }])[0]!;
    render(<Providers entries={[entry, ace]} kind="song" queueFull={new Set()} onChoose={() => {}} onBack={() => {}} />);
    const link = screen.getByRole("link", { name: "ACE Music" });
    expect(link.getAttribute("href")).toBe("https://acemusic.ai");
    expect(screen.getAllByRole("link", { name: "ACE Music" })).toHaveLength(1);
    expect(screen.getByText("Songs made with YuE2")).toBeTruthy();
  });
  it("creditTable lists only the actions the provider prices, in a fixed order", () => {
    expect(creditTable(5, { lyrics: 1, song: 4 })).toBe("5 credits: song 4 · lyrics 1");
  });
});

describe("style presets on the idea screen", () => {
  const draftBodies = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);

  function renderIdea(kind: "song" | "instrumental", preset: string) {
    vi.stubGlobal("fetch", vi.fn(async () => json({ lyrics: "[verse]\nhi", style: "s" })));
    const onDrafted = vi.fn();
    const onPreset = vi.fn();
    render(<Idea idea="a night drive" kind={kind} preset={preset} directory={{ status: "ok", entries: [entry] }}
      drafter={entry} allLimited={false} onIdea={() => {}} onKind={() => {}} onPreset={onPreset}
      onDrafted={onDrafted} onLimit={() => {}} />);
    return { onDrafted, onPreset };
  }

  it("renders a labelled Style select: Surprise me first, then one group per genre", () => {
    renderIdea("song", "");
    const select = screen.getByLabelText("Style") as HTMLSelectElement;
    expect(select.id).toBe("style");
    expect(select.options[0]!.text).toBe("Surprise me");
    expect(select.options[0]!.value).toBe("");
    const groups = [...select.querySelectorAll("optgroup")].map((g) => g.label);
    expect(groups).toEqual(STYLE_GROUPS.map((g) => g.genre));
    expect(select.options.length).toBe(1 + STYLE_GROUPS.flatMap((g) => g.presets).length);
    expect(screen.queryByText("Just describe what the song is about. The style is set.")).toBeNull();
  });

  it("choosing a preset reports its id", () => {
    const { onPreset } = renderIdea("song", "");
    fireEvent.change(screen.getByLabelText("Style"), { target: { value: "rock-shoegaze" } });
    expect(onPreset).toHaveBeenCalledWith("rock-shoegaze");
  });

  it("a chosen preset sends its tags (with the vocal part) in the draft request", async () => {
    const { onDrafted } = renderIdea("song", "rock-shoegaze");
    expect((screen.getByLabelText("Style") as HTMLSelectElement).value).toBe("rock-shoegaze");
    expect(screen.getByText("Just describe what the song is about. The style is set.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
    await waitFor(() => expect(onDrafted).toHaveBeenCalled());
    expect(draftBodies()[0]!.style).toBe(styleFor(presetById("rock-shoegaze")!, "song"));
    expect(String(draftBodies()[0]!.style)).toContain(presetById("rock-shoegaze")!.vocal!);
  });

  it("an instrumental sends the tags without the vocal part", async () => {
    const { onDrafted } = renderIdea("instrumental", "rock-shoegaze");
    fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
    await waitFor(() => expect(onDrafted).toHaveBeenCalled());
    expect(draftBodies()[0]!.style).toBe(presetById("rock-shoegaze")!.tags);
    expect(String(draftBodies()[0]!.style)).not.toContain("vocal");
  });

  it("Surprise me sends no style field", async () => {
    const { onDrafted } = renderIdea("song", "");
    fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
    await waitFor(() => expect(onDrafted).toHaveBeenCalled());
    expect(draftBodies()[0]).not.toHaveProperty("style");
  });

  it("Draft's redraft keeps using the chosen preset", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ lyrics: "[verse]\nhi", style: "s" })));
    const onChange = vi.fn();
    render(<Draft idea="x" kind="song" preset="electronic-synthwave" draft={{ lyrics: "l", style: "s" }} draftBy={entry}
      drafter={entry} onChange={onChange} onLimit={() => {}} onBack={() => {}} onNext={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Redraft" }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(draftBodies()[0]!.style).toBe(styleFor(presetById("electronic-synthwave")!, "song"));
  });
});

describe("an instrumental asks for a track, not a song idea", () => {
  function renderIdea(kind: "song" | "instrumental") {
    render(<Idea idea="" kind={kind} directory={{ status: "ok", entries: [entry] }} drafter={entry} allLimited={false}
      onIdea={() => {}} onKind={() => {}} onDrafted={() => {}} onLimit={() => {}} />);
  }

  it("the idea screen asks how the track should sound and prompts for instruments, tempo and shape", () => {
    renderIdea("instrumental");
    expect(screen.getByRole("heading", { name: "How should your track sound?" })).toBeTruthy();
    const box = screen.getByLabelText("Describe the track") as HTMLTextAreaElement;
    expect(box.placeholder).toMatch(/BPM/);
    expect(screen.getByText(/Name instruments, a tempo, a mood or how it should build/)).toBeTruthy();
    expect(screen.queryByLabelText("Your idea")).toBeNull();
  });

  it("a song keeps the idea wording", () => {
    renderIdea("song");
    expect(screen.getByRole("heading", { name: "What should your song be about?" })).toBeTruthy();
    expect(screen.getByLabelText("Your idea")).toBeTruthy();
    expect(screen.queryByText(/Name instruments/)).toBeNull();
  });

  it("the draft screen shows the brief in a multi-line box and keeps it on one line", () => {
    const onChange = vi.fn();
    render(<Draft idea="x" kind="instrumental" draft={{ lyrics: "", style: "Genre: ambient | Tempo: 70 BPM" }}
      draftBy={entry} drafter={entry} onChange={onChange} onBack={() => {}} onNext={() => {}} onLimit={() => {}} />);
    expect(screen.getByRole("heading", { name: "Your track brief" })).toBeTruthy();
    const box = screen.getByLabelText("Track brief");
    expect(box.tagName).toBe("TEXTAREA");
    fireEvent.change(box, { target: { value: "Genre: ambient\n| Tempo: 72 BPM" } });
    expect(onChange).toHaveBeenCalledWith({ lyrics: "", style: "Genre: ambient | Tempo: 72 BPM" });
  });
});

describe("an instrumental has a length", () => {
  const bodies = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);

  function renderIdea(kind: "song" | "instrumental", seconds?: number) {
    vi.stubGlobal("fetch", vi.fn(async () => json({ lyrics: "", style: "s" })));
    const onSeconds = vi.fn();
    render(<Idea idea="slow piano" kind={kind} {...(seconds === undefined ? {} : { seconds })} directory={{ status: "ok", entries: [entry] }}
      drafter={entry} allLimited={false} onIdea={() => {}} onKind={() => {}} onSeconds={onSeconds} onDrafted={() => {}} onLimit={() => {}} />);
    return { onSeconds };
  }

  it("offers lengths from 30 seconds to 5 minutes, one minute by default", () => {
    const { onSeconds } = renderIdea("instrumental");
    const select = screen.getByLabelText("Length") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["30 seconds", "1 minute", "2 minutes", "3 minutes", "5 minutes"]);
    expect(select.value).toBe("60");
    fireEvent.change(select, { target: { value: "180" } });
    expect(onSeconds).toHaveBeenCalledWith(180);
  });

  it("sends the chosen length with the draft", async () => {
    renderIdea("instrumental", 180);
    fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
    await vi.waitFor(() => expect(bodies().length).toBe(1));
    expect(bodies()[0]).toMatchObject({ kind: "instrumental", seconds: 180 });
  });

  it("a song has no length control and sends none", async () => {
    renderIdea("song", 180);
    expect(screen.queryByLabelText("Length")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
    await vi.waitFor(() => expect(bodies().length).toBe(1));
    expect("seconds" in bodies()[0]!).toBe(false);
  });

  it("a redraft keeps the length", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ lyrics: "", style: "s2" })));
    render(<Draft idea="x" kind="instrumental" seconds={120} draft={{ lyrics: "", style: "s" }} draftBy={entry} drafter={entry}
      onChange={() => {}} onBack={() => {}} onNext={() => {}} onLimit={() => {}} />);
    expect(screen.getByText(/2 minutes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Redraft" }));
    await vi.waitFor(() => expect(bodies().length).toBe(1));
    expect(bodies()[0]).toMatchObject({ seconds: 120 });
  });
});

describe("song screen engine credit", () => {
  const it0 = (kind: string) => ({ n: 0, kind, lyrics: "la", style: "pop", previewUrl: null, blobUrl: null,
    audioUrl: null, pending: false, failed: false });
  const view = (kind: string) => ({ state: "settled", creditsLeft: 8, queuePosition: null, etaS: null,
    iterations: [it0(kind)], covers: null });
  function renderSong(kind: string, songEngine: string | undefined, unlocked: boolean) {
    render(<Song name="Loop Garage" view={view(kind)} unlocked={unlocked} previewSrc="blob:p"
      fullSrc={unlocked ? "blob:f" : null} unlockError={null} costs={null} exhausted={false} busy={false}
      iterError={null} iterSrc={{}} onIterate={() => {}} onNewSong={() => {}} cover={null}
      paymentHash={"0x" + "ab".repeat(32)} songEngine={songEngine} />);
  }

  it.each([true, false])("credits ACE Music with a link on an ACE song (unlocked: %s)", (unlocked) => {
    renderSong("song", "ace", unlocked);
    expect(screen.getByRole("link", { name: "ACE Music" }).getAttribute("href")).toBe("https://acemusic.ai");
  });
  it("names no ACE credit for a YuE2 song, an unknown engine or an instrumental", () => {
    renderSong("song", "yue2", true);
    renderSong("song", undefined, true);
    renderSong("instrumental", "ace", true);
    expect(screen.queryByRole("link", { name: "ACE Music" })).toBeNull();
  });
});
