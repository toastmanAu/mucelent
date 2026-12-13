import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FiberTrail, fiberStage, shortHash } from "./FiberTrail";

afterEach(cleanup);

const HASH = "0x3fa9c1d2e4b5a6978877665544332211ffeeddccbbaa99887766554433c21e0a";

const states = () => screen.getAllByRole("listitem").map((li) => li.getAttribute("data-state"));

describe("FiberTrail", () => {
  it("names the three steps of a hold-invoice payment", () => {
    render(<FiberTrail stage="held" paymentHash={HASH} name="Night Owl Studio" />);
    expect(screen.getByRole("complementary", { name: "Fiber payment" })).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Held", "Delivered", "Settled"]);
  });

  it.each([
    ["invoice", ["todo", "todo", "todo"], /checked by your own node/],
    ["sending", ["active", "todo", "todo"], /on its way to Night Owl Studio/],
    ["held", ["done", "active", "todo"], /can't take it until your song exists/],
    ["delivered", ["done", "done", "active"], /reveals the key/],
    ["settled", ["done", "done", "done"], /That key decrypted your song/],
    ["returned", ["returned", "todo", "todo"], /back in your channel/],
  ] as const)("stage %s", (stage, expected, caption) => {
    render(<FiberTrail stage={stage} paymentHash={HASH} name="Night Owl Studio" />);
    expect(states()).toEqual(expected);
    expect(screen.getByText(caption)).toBeTruthy();
    const current = screen.getAllByRole("listitem").filter((li) => li.getAttribute("aria-current") === "step");
    expect(current.length).toBe((expected as readonly string[]).includes("active") ? 1 : 0);
  });

  it("shows the payment hash shortened, with the whole hash one hover away", () => {
    render(<FiberTrail stage="held" paymentHash={HASH} name="x" />);
    const chip = screen.getByTitle(HASH);
    expect(chip.textContent).toBe("3fa9c1d2…c21e0a");
    expect(shortHash("abcd")).toBe("abcd");
  });

  it("never shows a key: it takes none", () => {
    // @ts-expect-error the component has no prop for the preimage
    render(<FiberTrail stage="settled" paymentHash={HASH} name="x" preimage="0xk3yvalue" />);
    expect(document.body.textContent).not.toContain("k3yvalue");
  });

  it("maps a job's phase to a stage", () => {
    expect(fiberStage("awaiting_payment")).toBe("sending");
    expect(fiberStage("rendering")).toBe("held");
    expect(fiberStage("preview")).toBe("delivered");
    expect(fiberStage("unlocked")).toBe("settled");
    expect(fiberStage("refunded")).toBe("returned");
    expect(fiberStage("cancelled")).toBeNull();
    expect(fiberStage("bad_key")).toBeNull();
  });
});
