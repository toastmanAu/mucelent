import { defineConfig, devices } from "@playwright/test";

const PORT = 5287;

// The app runs in Vite's dedicated "e2e" mode: only there can it pick the fake node. Each test
// starts its own in-process fake provider (e2e/fakeProvider.ts) and stubs /api/providers.
export default defineConfig({
  testDir: "./e2e",
  timeout: 40_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx vite --mode e2e --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
