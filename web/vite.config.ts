/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// fiber-js (wasm in a worker) needs SharedArrayBuffer, which needs cross-origin isolation.
// The site backend sets the same headers in production.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  plugins: [react()],
  server: { headers: isolation },
  preview: { headers: isolation },
  test: { environment: "jsdom", include: ["src/**/*.test.{ts,tsx}"] },
});
