// Live bring-your-own-node run (Task 18): the real web app paying from the listener's own fnn over
// JSON-RPC instead of the in-browser node. Headless Chromium, fresh persistent profile.
//   node scripts/live/byo.mjs
// Flow: idea -> draft -> Night Owl Studio -> wallet: "Use my own node" + URL -> Connect -> top-up
// (real faucet) -> channel from the BYO node -> pay -> reload mid-render -> Reconnect -> unlock.
// Env: SITE_URL, PROFILE, OUT, PROVIDER, BYO_URL (default http://127.0.0.1:8252), BYO_TOKEN (optional),
// RELOAD_AFTER_S (seconds into the render before the reload, default 20).
import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import { chromium } from "../../web/node_modules/playwright/index.mjs";

const SITE = process.env.SITE_URL ?? "http://127.0.0.1:8480";
const PROFILE = process.env.PROFILE ?? `${os.homedir()}/.local/share/mucelent/byo-browser`;
const OUT = process.env.OUT ?? "/data/mucelent/samples/byo";
const PROVIDER = process.env.PROVIDER ?? "Night Owl Studio";
const BYO_URL = process.env.BYO_URL ?? "http://127.0.0.1:8252";
const BYO_TOKEN = process.env.BYO_TOKEN ?? "";
const RELOAD_AFTER_S = Number(process.env.RELOAD_AFTER_S ?? 20);
mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
const log = (m) => console.log(`${new Date().toISOString()} +${stamp()}s ${m}`);
const consoleLog = `${OUT}/console-byo.log`;

const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, viewport: { width: 430, height: 932 } });
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.on("console", (m) => appendFileSync(consoleLog, `${new Date().toISOString()} [${m.type()}] ${m.text()}\n`));
page.on("pageerror", (e) => appendFileSync(consoleLog, `${new Date().toISOString()} [pageerror] ${e.message}\n`));
page.on("requestfailed", (r) => appendFileSync(consoleLog, `${new Date().toISOString()} [requestfailed] ${r.method()} ${r.url()} ${r.failure()?.errorText}\n`));
let shot = 0;
const snap = async (name) => {
  const f = `${OUT}/byo-${String(++shot).padStart(2, "0")}-${name}.png`;
  await page.screenshot({ path: f, fullPage: true });
  log(`screenshot ${f}`);
};
const visible = (loc) => loc.first().isVisible().catch(() => false);
const title = async () => (await page.locator("h1, h2").allInnerTexts().catch(() => [])).join(" | ");
const alerts = async () => (await page.locator("[role=alert], .warn").allInnerTexts().catch(() => [])).join(" / ");

async function until(label, pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await pred()) return log(label);
    await page.waitForTimeout(1000);
  }
  await snap(`timeout-${label.replace(/\W+/g, "-")}`);
  throw new Error(`timeout waiting for: ${label} (title: ${await title()}; alerts: ${await alerts()})`);
}

async function ideaToProvider(idea) {
  await until("idea screen", () => visible(page.getByLabel("Your idea")), 60_000);
  await page.getByLabel("Your idea").fill(idea);
  log("click Write the draft");
  await page.getByRole("button", { name: "Write the draft" }).click();
  await until("draft written", async () => ((await page.getByRole("textbox", { name: "Lyrics" }).inputValue().catch(() => "")) || "").length > 20, 300_000);
  await snap("draft");
  await page.getByRole("button", { name: "Choose a provider" }).click();
  await until("provider list", () => visible(page.getByRole("button", { name: `Choose ${PROVIDER}` })), 60_000);
  await page.getByRole("button", { name: `Choose ${PROVIDER}` }).click();
}

async function switchToByo() {
  const sw = page.getByRole("switch", { name: "Use my own node" });
  await until("BYO switch enabled", async () => (await visible(sw)) && (await sw.isEnabled().catch(() => false)), 120_000);
  await snap("wallet-browser-node");
  log("toggle Use my own node");
  await sw.check();
  await page.getByLabel("Fiber RPC URL").fill(BYO_URL);
  if (BYO_TOKEN) await page.getByLabel("Auth token (optional)").fill(BYO_TOKEN);
  log(`connect ${BYO_URL}`);
  await page.getByRole("button", { name: "Connect" }).click();
  await until("using own node", () => visible(page.getByText(`Using your node at ${new URL(BYO_URL).href}`)), 60_000);
  await snap("wallet-byo-connected");
}

async function walletToPay() {
  let last = "";
  let toppedUp = false;
  let opened = false;
  const end = Date.now() + 20 * 60_000;
  while (Date.now() < end) {
    const t = await title();
    if (t !== last) {
      log(`wallet: ${t} ${await alerts()}`);
      last = t;
      await snap(`wallet-${t.split("|").pop().trim().replace(/\W+/g, "-").slice(0, 40)}`);
    }
    if (await visible(page.getByRole("button", { name: /^Pay \d+ CKB$/ }))) return log("pay screen");
    if (/Something got stuck|can't be paid/.test(t)) throw new Error(`wallet error: ${await alerts()}`);
    if (!toppedUp && (await visible(page.getByRole("button", { name: "Top me up" })))) {
      toppedUp = true;
      log("click Top me up (real faucet, BYO node's address)");
      await page.getByRole("button", { name: "Top me up" }).click();
    }
    if (!opened && (await visible(page.getByRole("button", { name: "Open channel" })))) {
      opened = true;
      log("click Open channel (from the BYO node)");
      await page.getByRole("button", { name: "Open channel" }).click();
    }
    if (await visible(page.getByRole("button", { name: "Check my balance" }))) {
      throw new Error(`top-up problem: ${await alerts()}`);
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("wallet did not reach the pay screen in 20 min");
}

async function waitUnlocked() {
  await until("unlocked", () => visible(page.getByRole("heading", { name: "Unlocked" })), 15 * 60_000);
  await until("full audio", () => page.getByTestId("full-audio").getAttribute("src", { timeout: 500 }).then((s) => !!s?.startsWith("blob:")).catch(() => false), 120_000);
  await snap("unlocked");
}

try {
  await page.goto(SITE);
  await ideaToProvider("a radio ham who talks to the same stranger every night across the sea");
  await switchToByo();
  await walletToPay();
  await snap("pay");
  const pay = page.getByRole("button", { name: /^Pay \d+ CKB$/ });
  log(`click ${await pay.innerText()}`);
  await pay.click();
  await until("rendering", () => visible(page.getByRole("heading", { name: "Rendering your song" })), 120_000);
  await snap("rendering");
  await page.waitForTimeout(RELOAD_AFTER_S * 1000);
  log("RELOAD mid-render");
  await page.reload();
  await until("reconnect prompt", async () =>
    (await visible(page.getByRole("heading", { name: "Reconnect your node" }))) ||
    (await visible(page.getByRole("heading", { name: "Songs in progress" }))), 60_000);
  if (await visible(page.getByRole("heading", { name: "Songs in progress" }))) {
    await snap("resume-list");
    await page.locator(".resume-item").first().click();
    await until("reconnect prompt", () => visible(page.getByRole("heading", { name: "Reconnect your node" })), 30_000);
  }
  await snap("reconnect");
  const url = await page.getByLabel("Node RPC URL").inputValue();
  log(`reconnect form prefilled with: ${url}`);
  if (BYO_TOKEN) await page.getByLabel("Token (optional, not saved)").fill(BYO_TOKEN);
  await page.getByRole("button", { name: "Connect" }).click();
  log("reconnect clicked");
  await waitUnlocked();
  log("DONE");
} catch (e) {
  log(`FAILED: ${e.message}`);
  await snap("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  await ctx.close();
}
