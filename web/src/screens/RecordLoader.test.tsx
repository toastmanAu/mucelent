import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Progress } from "./Progress";
import { RecordLoader } from "./WalletParts";

afterEach(cleanup);

const noop = () => {};
const progress = (phase: "rendering" | "awaiting_payment" | "refunded") =>
  render(<Progress name="Night Owl Studio" phase={phase} view={null} viewLost={false} paymentHash="0xab" onNewSong={noop} onDismiss={noop} />);

describe("the spinning record", () => {
  it("is decoration only: hidden from screen readers", () => {
    const { container } = render(<RecordLoader />);
    const loader = container.querySelector(".record-loader");
    expect(loader).not.toBeNull();
    expect(loader!.getAttribute("aria-hidden")).toBe("true");
    expect(loader!.querySelector(".record")).not.toBeNull();
    expect(loader!.querySelector(".tonearm")).not.toBeNull();
  });

  it("turns on the progress screen while a song is rendering", () => {
    const { container } = progress("rendering");
    expect(screen.getByRole("heading", { name: "Rendering your song" })).toBeTruthy();
    expect(container.querySelector(".record-loader")).not.toBeNull();
  });

  it("turns while the payment is on its way", () => {
    expect(progress("awaiting_payment").container.querySelector(".record-loader")).not.toBeNull();
  });

  it("is not shown once a render has failed and been refunded", () => {
    expect(progress("refunded").container.querySelector(".record-loader")).toBeNull();
  });
});
