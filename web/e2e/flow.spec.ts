import { expect, test as base, type Page } from "@playwright/test";
import { DEMO_PROVIDERS, FakeNetwork } from "./fakeProvider";

// One fake provider network per test: a fresh "world" for every flow.
const test = base.extend<{ net: FakeNetwork }>({
  net: async ({}, use) => {
    const net = new FakeNetwork(DEMO_PROVIDERS);
    await net.start();
    await use(net);
    await net.stop();
  },
});

/** Point the e2e build at this test's fake network and stub the site's provider directory. */
async function open(page: Page, net: FakeNetwork): Promise<void> {
  await page.addInitScript((url) => {
    (window as unknown as { __mucelentE2e: { networkUrl: string } }).__mucelentE2e = { networkUrl: url };
  }, net.url);
  await page.route("**/api/providers", (route) => route.fulfill({ json: net.directory() }));
  await page.goto("/");
}

/** Idea -> Draft -> Providers -> Wallet -> Pay, ending on the Pay screen for `provider`. */
async function toPay(page: Page, provider = "Night Owl Studio", expectInvoice = true): Promise<void> {
  await page.getByLabel("Your idea").fill("a night drive through a sleeping city");
  await page.getByRole("button", { name: "Write the draft" }).click();
  await expect(page.getByRole("textbox", { name: "Lyrics" })).toHaveValue(/Draft 1 about a night drive/);
  await page.getByRole("button", { name: "Choose a provider" }).click();
  await page.getByRole("button", { name: `Choose ${provider}` }).click();
  await page.getByRole("button", { name: "Open channel" }).click();
  if (expectInvoice) await expect(page.getByText("Your payment is held until your song is ready")).toBeVisible();
}

async function payAndWaitForRender(page: Page): Promise<void> {
  await expect(page.getByTestId("pay-amount")).toHaveText("20 CKB");
  await page.getByRole("button", { name: "Pay 20 CKB" }).click();
  await expect(page.getByRole("heading", { name: "Rendering your song" })).toBeVisible();
}

async function expectUnlocked(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Unlocked" })).toBeVisible();
  await expect(page.getByTestId("full-audio")).toHaveAttribute("src", /^blob:/);
}

test("happy path idea to unlocked song", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await expect(page.getByText("Queue position 2")).toBeVisible();
  await net.complete("alpha", "manual");
  // The preview plays before the key arrives.
  await expect(page.getByTestId("preview-audio")).toHaveAttribute("src", /^blob:/);
  await expect(page.getByText("Unlocking when Night Owl Studio releases the key…")).toBeVisible();
  await net.settle("alpha");
  await expectUnlocked(page);
  await expect(page.getByRole("link", { name: "Download" })).toHaveAttribute("href", /^blob:/);
  await expect(page.getByText("10 credits left")).toBeVisible();
});

test("a chosen style preset's tags reach the draft's Style field", async ({ page, net }) => {
  await open(page, net);
  await page.getByLabel("Your idea").fill("a night drive through a sleeping city");
  await page.getByLabel("Style").selectOption({ label: "Synthwave" });
  await expect(page.getByText("Just describe what the song is about. The style is set.")).toBeVisible();
  await page.getByRole("button", { name: "Write the draft" }).click();
  await expect(page.getByRole("textbox", { name: "Style" })).toHaveValue(
    "synthwave, nostalgic, driving mid-tempo, analog synths, gated drums, neon arpeggios, airy male vocal");
  await page.getByRole("button", { name: "Change idea" }).click();
  await expect(page.getByLabel("Style")).toHaveValue("electronic-synthwave");
});

test("iteration spends credits", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await net.complete("alpha", 0);
  await expectUnlocked(page);
  await expect(page.getByText("10 credits left")).toBeVisible();
  await page.getByRole("button", { name: /^New version/ }).click();
  await expect(page.getByText("7 credits left")).toBeVisible();
  await expect(page.getByTestId("iteration-1-audio")).toHaveAttribute("src", /^blob:/);
});

test("new version right after unlock waits for the provider to finish settling", async ({ page, net }) => {
  net.settleLagMs = "manual"; // key released, state not yet "settled": iterations get 409 not_settled
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await net.complete("alpha", 0);
  await expectUnlocked(page);
  await page.getByRole("button", { name: /^New version/ }).click();
  await expect(page.getByText("The provider is finalising your payment — try again in a few seconds.")).toBeVisible();
  net.finalize("alpha");
  // Retried once by itself after 3 s.
  await expect(page.getByText("7 credits left")).toBeVisible();
});

test("reload during render", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Rendering your song" })).toBeVisible();
  await net.complete("alpha", 0);
  await expectUnlocked(page);
});

test("render failure shows refunded", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  net.fail("alpha");
  await expect(page.getByText("Render failed — your payment was returned")).toBeVisible();
  // Done: a reload no longer resumes it.
  await page.reload();
  await expect(page.getByLabel("Your idea")).toBeVisible();
});

test("queue full disables provider", async ({ page, net }) => {
  net.provider("alpha").queueFull = true;
  await open(page, net);
  await toPay(page, "Night Owl Studio", false);
  await expect(page.getByRole("alert")).toContainText("queue is full");
  await page.getByRole("button", { name: "Pick another provider" }).click();
  await expect(page.getByRole("button", { name: "Choose Night Owl Studio" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Choose Basement Rig" })).toBeDisabled(); // offline
});

test("no credits shows message and disables actions", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await net.complete("alpha", 0);
  await expectUnlocked(page);
  net.drain("alpha"); // spent in another tab
  await page.getByRole("button", { name: /^New version/ }).click();
  await expect(page.getByText("You've used all the credits for this song.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^New version/ })).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Rewrite lyrics/ })).toBeDisabled();
});

test("an unlocked song and its credits survive a reload, and a new version still works", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await net.complete("alpha", 0);
  await expectUnlocked(page);
  await page.getByRole("button", { name: /^New version/ }).click();
  await expect(page.getByText("7 credits left")).toBeVisible();
  await expect(page.getByTestId("iteration-1-audio")).toHaveAttribute("src", /^blob:/);

  await page.reload();
  // The app starts on the list, not inside the old song.
  await expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible();
  await expect(page.getByText("Unlocked · 7 credits left")).toBeVisible();
  await page.getByRole("button", { name: /Night Owl Studio/ }).click();
  await expectUnlocked(page); // re-unlocked through the node's persisted payment
  await expect(page.getByText("7 credits left")).toBeVisible();
  await expect(page.getByTestId("iteration-1-audio")).toHaveAttribute("src", /^blob:/);
  await page.getByRole("button", { name: /^New version/ }).click();
  await expect(page.getByText("4 credits left")).toBeVisible();
  await expect(page.getByTestId("iteration-2-audio")).toHaveAttribute("src", /^blob:/);
});

test("starting a new song strands nothing; Remove asks first", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await net.complete("alpha", 0);
  await expectUnlocked(page);
  await page.getByRole("button", { name: "Start a new song" }).click();
  await expect(page.getByLabel("Your idea")).toBeVisible();
  await page.getByRole("button", { name: "Your songs (1)" }).click();
  await expect(page.getByText("Unlocked · 10 credits left")).toBeVisible();
  await page.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText(/Remove this song from this browser\?/)).toBeVisible();
  await page.getByRole("button", { name: "Keep it" }).click();
  await expect(page.getByText("Unlocked · 10 credits left")).toBeVisible();
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("button", { name: "Yes, remove" }).click();
  await expect(page.getByLabel("Your idea")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Your idea")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Your songs/ })).toHaveCount(0);
});

test("cover art: previews are free, one unlocks with its own payment, and it survives a reload", async ({ page, net }) => {
  await open(page, net);
  await toPay(page);
  await payAndWaitForRender(page);
  await net.complete("alpha", 0);
  await expectUnlocked(page);
  const songHash = net.latest("alpha").paymentHash;
  const card = page.getByRole("region", { name: "Cover art" });

  await card.getByRole("button", { name: "Create cover art" }).click();
  await expect(card.getByText("Pick one to unlock at full size")).toBeVisible();
  for (let i = 1; i <= 4; i++) await expect(card.getByRole("img", { name: `Cover option ${i}` })).toHaveAttribute("src", /^blob:/);
  expect(net.sent).toEqual([songHash]); // the previews cost nothing

  await card.getByRole("button", { name: "Cover option 2" }).click();
  await expect(card.getByRole("button", { name: "Cover option 2" })).toHaveAttribute("aria-pressed", "true");
  await card.getByRole("button", { name: "Unlock full size · 2 CKB" }).click();
  await expect(card.getByRole("img", { name: "Cover art, full size" })).toHaveAttribute("src", /^blob:/);
  await expect(card.getByRole("link", { name: "Download" })).toHaveAttribute("download", "mucelent-cover-2.png");
  const coverHash = net.latest("alpha").covers.items[1]!.hash!;
  expect(coverHash).not.toBe(songHash);
  expect(net.sent).toEqual([songHash, coverHash]); // its own payment, once
  expect(net.payments.get(coverHash)?.status).toBe("Success");

  await page.reload();
  await expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible();
  await page.getByRole("button", { name: /Night Owl Studio/ }).click();
  await expectUnlocked(page);
  // Re-unlocked from the node's stored payment: nothing paid again.
  await expect(card.getByRole("img", { name: "Cover art, full size" })).toHaveAttribute("src", /^blob:/);
  await expect(card.getByRole("button", { name: "Cover option 2" })).toHaveAttribute("aria-pressed", "true");
  expect(net.sent).toEqual([songHash, coverHash]);
});
