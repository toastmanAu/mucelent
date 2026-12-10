import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { BrowserNode } from "./fiber/BrowserNode";
import type { ListenerNode } from "./fiber/ListenerNode";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

function boot(node: ListenerNode): void {
  createRoot(root!).render(<StrictMode><App node={node} /></StrictMode>);
}

// The fake node exists only in `vite --mode e2e`. In any other build this condition is the
// constant `false`, so the dynamic import and the whole e2e module are dropped from the bundle.
if (import.meta.env.MODE === "e2e") {
  import("./e2e/E2eNode").then((m) => boot(m.createE2eNode())).catch((e: unknown) => {
    root.textContent = `e2e mode: ${e instanceof Error ? e.message : String(e)}`;
  });
} else {
  // Constructing a BrowserNode does nothing; fiber-js loads only when the wallet starts it.
  boot(new BrowserNode());
}
