import { defineConfig } from "vite";
// fiber-js allocates SharedArrayBuffers, so the page must be cross-origin isolated.
export default defineConfig({
  server: { host: "127.0.0.1", port: 5190, headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } },
  preview: { host: "127.0.0.1", port: 5190, headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } },
  optimizeDeps: { exclude: ["@nervosnetwork/fiber-js"] },
  worker: { format: "es" },
});
