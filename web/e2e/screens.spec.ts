// Screenshots of every listener screen at desktop and phone width, for review (not a test).
// Run: MUCELENT_SCREENS=/data/mucelent/samples/screens npx playwright test e2e/screens.spec.ts

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { DEMO_PROVIDERS, FakeNetwork } from "./fakeProvider";

const OUT = process.env["MUCELENT_SCREENS"];
test.skip(!OUT, "set MUCELENT_SCREENS to a directory to take screenshots");

for (const width of [1280, 360]) {
  test(`screens at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    const dir = OUT!;
    mkdirSync(dir, { recursive: true });
    await page.setViewportSize({ width, height: width === 360 ? 780 : 900 });
    const net = new FakeNetwork(DEMO_PROVIDERS);
    await net.start();
    try {
      const shot = async (name: string) => {
        await page.waitForTimeout(700); // let the reveal transition finish
        await page.screenshot({ path: join(dir, `${name}-${width}.png`), fullPage: true });
      };
      await page.addInitScript((url) => {
        (window as unknown as { __mucelentE2e: { networkUrl: string } }).__mucelentE2e = { networkUrl: url };
        localStorage.setItem("mucelent.keyNoticeDismissed", "1");
      }, net.url);
      await page.route("**/api/providers", (route) => route.fulfill({ json: net.directory() }));
      await page.goto("/");

      const toPay = async (p: Page) => {
        await p.getByLabel("Your idea").fill("a night drive through a sleeping city, windows down");
        await shot("01-idea");
        await p.getByRole("button", { name: "Write the draft" }).click();
        await expect(p.getByRole("textbox", { name: "Lyrics" })).toBeVisible();
        await shot("02-draft");
        await p.getByRole("button", { name: "Choose a provider" }).click();
        await shot("03-providers");
        await p.getByRole("button", { name: "Choose Night Owl Studio" }).click();
        await expect(p.getByRole("button", { name: "Open channel" })).toBeVisible();
        await shot("04-wallet");
        await p.getByRole("button", { name: "Open channel" }).click();
        await expect(p.getByTestId("pay-amount")).toHaveText("20 CKB");
        await shot("05-pay");
        await p.getByRole("button", { name: "Pay 20 CKB" }).click();
        await expect(p.getByRole("heading", { name: "Rendering your song" })).toBeVisible();
        await expect(p.getByText("Queue position 2")).toBeVisible();
      };

      await toPay(page);
      await shot("06-progress");
      await net.complete("alpha", "manual");
      await expect(page.getByTestId("preview-audio")).toBeVisible();
      await shot("07-song-preview");
      await net.settle("alpha");
      await expect(page.getByRole("heading", { name: "Unlocked" })).toBeVisible();
      await shot("08-song-unlocked");
      await page.getByRole("button", { name: /^New version/ }).click();
      await expect(page.getByTestId("iteration-1-audio")).toBeVisible();
      await shot("09-song-iterations");

      // A failed render, refunded.
      await page.getByRole("button", { name: "Start a new song" }).click();
      await page.getByLabel("Your idea").fill("rain on a tin roof");
      await page.getByRole("button", { name: "Write the draft" }).click();
      await page.getByRole("button", { name: "Choose a provider" }).click();
      await page.getByRole("button", { name: "Choose Night Owl Studio" }).click();
      await page.getByRole("button", { name: "Pay 20 CKB" }).click();
      await expect(page.getByRole("heading", { name: "Rendering your song" })).toBeVisible();
      net.fail("alpha");
      await expect(page.getByText("Render failed — your payment was returned")).toBeVisible();
      await shot("10-refunded");

      // Two songs left rendering: the resume list after a reload.
      for (const idea of ["a lighthouse keeper's last night", "breakfast on the moon"]) {
        await page.getByRole("button", { name: /Start (a new|another) song/ }).click();
        await page.evaluate(() => sessionStorage.removeItem("mucelent.session")); // 3 drafts per session
        await page.getByLabel("Your idea").fill(idea);
        await page.getByRole("button", { name: "Write the draft" }).click();
        await page.getByRole("button", { name: "Choose a provider" }).click();
        await page.getByRole("button", { name: "Choose Night Owl Studio" }).click();
        await page.getByRole("button", { name: "Pay 20 CKB" }).click();
        await expect(page.getByRole("heading", { name: "Rendering your song" })).toBeVisible();
      }
      await page.reload();
      await expect(page.getByRole("heading", { name: "Songs in progress" })).toBeVisible();
      await shot("11-resume");

      // Queue full: the provider card is disabled.
      net.provider("alpha").queueFull = true;
      await page.getByRole("button", { name: "Start a new song" }).click();
      await page.evaluate(() => sessionStorage.removeItem("mucelent.session"));
      await page.getByLabel("Your idea").fill("a song for a queue");
      await page.getByRole("button", { name: "Write the draft" }).click();
      await page.getByRole("button", { name: "Choose a provider" }).click();
      await page.getByRole("button", { name: "Choose Night Owl Studio" }).click();
      await page.getByRole("button", { name: "Open channel" }).click(); // the reload dropped the fake node's channel
      await expect(page.getByRole("alert")).toContainText("queue is full");
      await shot("12-pay-queue-full");
      await page.getByRole("button", { name: "Pick another provider" }).click();
      await shot("13-providers-queue-full");

      // A song paid from the listener's own fnn, after a reload: reconnect that node.
      await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("mucelent-requests", 1);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const tx = req.result.transaction("requests", "readwrite");
          tx.objectStore("requests").clear();
          tx.objectStore("requests").put({
            providerUrl: "http://127.0.0.1:9/p/alpha", requestId: "f".repeat(32), paymentHash: "0x" + "ab".repeat(32),
            invoice: "x", createdAt: Date.now(), paidVia: "byo", byoUrl: "http://127.0.0.1:8227", done: false,
          });
          tx.oncomplete = () => { req.result.close(); resolve(); };
        };
      }));
      await page.reload();
      await expect(page.getByRole("heading", { name: "Reconnect your node" })).toBeVisible();
      await shot("14-reconnect-byo");
    } finally {
      await net.stop();
    }
  });
}
