import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App";

describe("App shell", () => {
  it("renders the licence attribution footer", () => {
    render(<App />);
    const link = screen.getByRole("link", { name: "Powered by Stability AI" });
    expect(link.getAttribute("href")).toBe("https://stability.ai/");
    expect(screen.getByText(/YuE2 by M-A-P \(CC BY-NC 4\.0\)/)).toBeTruthy();
  });
});
