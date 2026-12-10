import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App, firstOnlineProvider } from "./App";

const info = (name: string, extra: Record<string, unknown> = {}) => ({
  id: name, name, price_shannons: 2e9, allowance: 10, costs: {}, kinds: ["song"],
  fnn_pubkey: null, fnn_ws_addr: null, queue_eta_s: 0, url: `https://${name}.example`, online: true, ...extra,
});

describe("App shell", () => {
  it("renders the licence attribution footer", async () => {
    render(<App fetchImpl={vi.fn(async () => new Response("[]")) as unknown as typeof fetch} />);
    const link = screen.getByRole("link", { name: "Powered by Stability AI" });
    expect(link.getAttribute("href")).toBe("https://stability.ai/");
    expect(screen.getByText(/YuE2 by M-A-P \(CC BY-NC 4\.0\)/)).toBeTruthy();
    await act(async () => {});
    expect(screen.getByText(/no provider is online/i)).toBeTruthy();
  });

  it("mounts the wallet for the first online provider", async () => {
    const list = [{ url: "https://down.example", online: false }, info("Night Owl Studio"), info("Loop Garage")];
    render(<App fetchImpl={vi.fn(async () => new Response(JSON.stringify(list))) as unknown as typeof fetch} />);
    await act(async () => {});
    // fnn_pubkey is null here, so the wallet says so instead of starting the node.
    expect(screen.getByText(/Night Owl Studio can't take Fiber payments/)).toBeTruthy();
  });
});

describe("firstOnlineProvider", () => {
  it("skips offline and malformed entries", () => {
    expect(firstOnlineProvider([{ online: true, name: 3 }, info("B")])?.name).toBe("B");
    expect(firstOnlineProvider([{ url: "x", online: false }])).toBeNull();
    expect(firstOnlineProvider({})).toBeNull();
  });
});
