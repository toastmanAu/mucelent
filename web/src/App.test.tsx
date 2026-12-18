import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { FakeNode } from "./fiber/FakeNode";
import { RequestsDb } from "./state/requests";

const info = (name: string, extra: Record<string, unknown> = {}) => ({
  id: name, name, price_shannons: 2e9, allowance: 10, costs: { song: 3, instrumental: 2, lyrics: 1 }, kinds: ["song"],
  fnn_pubkey: null, fnn_ws_addr: null, queue_eta_s: 0, url: `https://${name.replace(/ /g, "")}.example`, online: true, ...extra,
});
const fetchList = (list: unknown) => vi.fn(async () => new Response(JSON.stringify(list))) as unknown as typeof fetch;
let dbN = 0;
const freshDb = () => { const name = `app-test-${dbN++}`; return () => RequestsDb.open(name); };

afterEach(cleanup);

describe("App", () => {
  it("renders the licence attribution footer", async () => {
    render(<App node={new FakeNode()} fetchImpl={fetchList([])} openDb={freshDb()} />);
    const link = screen.getByRole("link", { name: "Powered by Stability AI" });
    expect(link.getAttribute("href")).toBe("https://stability.ai/");
    expect(screen.getByText(/YuE2 by M-A-P \(CC BY-NC 4\.0\)/)).toBeTruthy();
    expect(screen.getByText(/Lyrics: Qwen/)).toBeTruthy();
    expect(screen.getByText(/Instrumentals: Stable Audio 3/)).toBeTruthy();
    expect(screen.getByText(/Cover art: FLUX\.2 klein/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "ACE Music" }).getAttribute("href")).toBe("https://acemusic.ai");
    await act(async () => {});
  });

  it("starts at the idea and names the draft provider (first online for the kind)", async () => {
    const list = [{ url: "https://down.example", online: false }, info("Night Owl Studio"), info("Loop Garage")];
    render(<App node={new FakeNode()} fetchImpl={fetchList(list)} openDb={freshDb()} />);
    await act(async () => {});
    expect(await screen.findByLabelText("Your idea")).toBeTruthy();
    expect(screen.getByText("Night Owl Studio")).toBeTruthy();
  });

  it("shows a clear empty state when no provider is online", async () => {
    render(<App node={new FakeNode()} fetchImpl={fetchList([info("x", { online: false })])} openDb={freshDb()} />);
    expect(await screen.findByText(/No provider is online for songs right now/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Write the draft" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders provider names as text, never markup", async () => {
    render(<App node={new FakeNode()} fetchImpl={fetchList([info("<img src=x onerror=alert(1)>")])} openDb={freshDb()} />);
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });

  it("keeps the chosen style preset when going back from the draft", async () => {
    const draftFetch = vi.fn(async () => new Response(JSON.stringify({ lyrics: "[verse]\nhi", style: "dream pop" })));
    vi.stubGlobal("fetch", draftFetch);
    try {
      render(<App node={new FakeNode()} fetchImpl={fetchList([info("Night Owl Studio")])} openDb={freshDb()} />);
      fireEvent.change(await screen.findByLabelText("Your idea"), { target: { value: "a night drive" } });
      fireEvent.change(screen.getByLabelText("Style"), { target: { value: "indie-dream-pop" } });
      await waitFor(() => expect((screen.getByRole("button", { name: "Write the draft" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole("button", { name: "Write the draft" }));
      fireEvent.click(await screen.findByRole("button", { name: "Change idea" }));
      expect(((await screen.findByLabelText("Style")) as HTMLSelectElement).value).toBe("indie-dream-pop");
      const body = JSON.parse((draftFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
      expect(body.style).toMatch(/^dream pop, ethereal/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resumes an open request at Progress", async () => {
    const open = freshDb();
    const db = await open();
    await db.save({ providerUrl: "https://p.example", requestId: "r1", paymentHash: "0x" + "ab".repeat(32), invoice: "inv", createdAt: 1, paidVia: "browser", byoUrl: null });
    db.close();
    const fetchImpl = vi.fn(async (url: string) =>
      url === "/api/providers" ? new Response("[]") : new Response(JSON.stringify({ reason: "x" }), { status: 500 })) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    try {
      render(<App node={new FakeNode()} fetchImpl={fetchImpl} openDb={open} />);
      expect(await screen.findByRole("heading", { name: "Rendering your song" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
