import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Hero } from "./Hero";

afterEach(cleanup);

describe("Hero", () => {
  it("says what the site does and how it works in three steps", () => {
    render(<Hero />);
    expect(screen.getByRole("heading", { name: /Type an idea\.\s*Get a song\./ })).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["1Describe it", "2Pick a studio", "3Pay on delivery"]);
  });
  it("is just the headline and its action when compact", () => {
    render(<Hero compact><button type="button">Go</button></Hero>);
    expect(screen.queryAllByRole("listitem")).toEqual([]);
    expect(screen.getByRole("button", { name: "Go" })).toBeTruthy();
  });
  it("keeps the decorative record away from screen readers", () => {
    const { container } = render(<Hero />);
    expect(container.querySelector(".hero-record")?.getAttribute("aria-hidden")).toBe("true");
  });
});
