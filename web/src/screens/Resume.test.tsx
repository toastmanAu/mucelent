import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job } from "../state/flow";
import { canRemove, Resume } from "./Resume";

const view = (state: string) => ({ kind: "view" as const, view: { state, creditsLeft: 7, queuePosition: null, etaS: null, iterations: [], covers: null } });
const job: Job = { providerUrl: "https://p.example", requestId: "r".repeat(32), paymentHash: "0x" + "ab".repeat(32), paidVia: "browser", byoUrl: null };
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
const stubState = (state: string) =>
  vi.stubGlobal("fetch", vi.fn(async () => json({ state, credits_left: 7, queue_position: null, eta_s: null, iterations: [] })));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("canRemove", () => {
  it("allows a song whose payment is final: taken or returned", () => {
    for (const s of ["settled", "cancelled", "expired"]) expect(canRemove(view(s))).toBe(true);
  });
  it("refuses while a held payment could still be taken, or the state is not known", () => {
    for (const s of ["invoiced", "paid_held", "rendering", "ready", "something_new"]) expect(canRemove(view(s))).toBe(false);
    expect(canRemove({ kind: "loading" })).toBe(false);
    expect(canRemove({ kind: "unknown" })).toBe(false);
  });
});

describe("Resume rows", () => {
  it("names a song by its idea, with the studio and status beside it", async () => {
    stubState("settled");
    const entries = [{ url: "https://p.example", info: { name: "Night Owl Studio" } }] as never;
    render(<Resume jobs={[{ ...job, title: "A night drive" }]} entries={entries} onOpen={() => {}} onRemove={() => {}} onNewSong={() => {}} />);
    const row = await screen.findByRole("button", { name: /A night drive/ });
    expect(row.textContent).toContain("Night Owl Studio");
    expect(await screen.findByText(/Unlocked · 7 credits left/)).toBeTruthy();
  });
  it("falls back to the studio's name for a song saved before titles existed", () => {
    stubState("settled");
    const entries = [{ url: "https://p.example", info: { name: "Night Owl Studio" } }] as never;
    render(<Resume jobs={[job]} entries={entries} onOpen={() => {}} onRemove={() => {}} onNewSong={() => {}} />);
    expect(screen.getByRole("button", { name: /Song by Night Owl Studio/ })).toBeTruthy();
  });
  it("makes starting a new song the one primary action, under the headline", () => {
    stubState("settled");
    const onNewSong = vi.fn();
    const { container } = render(<Resume jobs={[job]} entries={[]} onOpen={() => {}} onRemove={() => {}} onNewSong={onNewSong} />);
    expect(container.querySelector(".hero")).toBeTruthy();
    const primary = container.querySelectorAll(".btn-primary");
    expect(primary.length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Start a new song" }));
    expect(onNewSong).toHaveBeenCalledTimes(1);
  });
});

describe("Resume", () => {
  const show = () => render(<Resume jobs={[job]} entries={[]} onOpen={() => {}} onRemove={() => {}} onNewSong={() => {}} />);

  it("offers no Remove on a song that is still rendering, and says why", async () => {
    stubState("rendering");
    show();
    await screen.findByText("Rendering");
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText(/still pay for it when it finishes/)).toBeTruthy();
  });

  it("offers Remove once the song is unlocked", async () => {
    stubState("settled");
    const onRemove = vi.fn();
    render(<Resume jobs={[job]} entries={[]} onOpen={() => {}} onRemove={onRemove} onNewSong={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, remove" }));
    expect(onRemove).toHaveBeenCalledWith(job);
  });
});
