// Live testnet driver for the real Mucelent web app (Task 17). Headless Chromium, persistent
// profile = one browser Fiber node with its own wallet.
//   node scripts/live/drive.mjs full   idea -> draft -> provider -> wallet/top-up -> channel -> pay -> unlock -> one iteration
//   node scripts/live/drive.mjs drill  pay a second request, stop mucelent-broker mid-render, expect the refund copy,
//                                      start the broker again, then one more request must unlock
//   node scripts/live/drive.mjs marathon  ROUNDS (default 3) songs in one tab, each with covers and one cover unlock; logs memory
//   node scripts/live/drive.mjs cover  full song purchase, then Create cover art -> four previews -> unlock one (2 CKB)
//                                      -> reload (it unlocks again without paying) -> unlock a second one
// Env: SITE_URL (default http://127.0.0.1:8480), PROFILE, OUT (screenshots + console log), PROVIDER (button name),
//      STYLE (a preset label, e.g. Synthwave).
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import { chromium } from "../../web/node_modules/playwright/index.mjs";

const mode = process.argv[2] ?? "full";
const SITE = process.env.SITE_URL ?? "http://127.0.0.1:8480";
const PROFILE = process.env.PROFILE ?? `${os.homedir()}/.local/share/mucelent/live-browser`;
const OUT = process.env.OUT ?? "/data/mucelent/samples/live";
const PROVIDER = process.env.PROVIDER ?? "Night Owl Studio";
const STYLE = process.env.STYLE ?? ""; // a preset's label in the Style menu; empty = "Surprise me"
mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
const log = (m) => console.log(`${new Date().toISOString()} +${stamp()}s ${m}`);
const consoleLog = `${OUT}/console-${mode}.log`;

const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, viewport: { width: 430, height: 932 } });
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.on("console", (m) => appendFileSync(consoleLog, `${new Date().toISOString()} [${m.type()}] ${m.text()}\n`));
page.on("pageerror", (e) => appendFileSync(consoleLog, `${new Date().toISOString()} [pageerror] ${e.message}\n`));
let shot = 0;
const snap = async (name) => {
  const f = `${OUT}/${mode}-${String(++shot).padStart(2, "0")}-${name}.png`;
  await page.screenshot({ path: f, fullPage: true });
  log(`screenshot ${f}`);
};
const visible = (loc) => loc.first().isVisible().catch(() => false);
const title = async () => (await page.locator("h1, h2").allInnerTexts().catch(() => [])).join(" | ");

async function until(label, pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await pred()) return log(`${label}`);
    await page.waitForTimeout(1000);
  }
  await snap(`timeout-${label.replace(/\W+/g, "-")}`);
  throw new Error(`timeout waiting for: ${label} (title: ${await title()})`);
}

async function ideaToProvider(idea) {
  await until("idea screen", () => visible(page.getByLabel("Your idea")), 60_000);
  await page.getByLabel("Your idea").fill(idea);
  if (STYLE) {
    await page.getByLabel("Style").selectOption({ label: STYLE });
    log(`style preset: ${STYLE}`);
  }
  await snap("idea");
  log("click Write the draft");
  await page.getByRole("button", { name: "Write the draft" }).click();
  await until("draft written", async () => ((await page.getByRole("textbox", { name: "Lyrics" }).inputValue().catch(() => "")) || "").length > 20, 300_000);
  await snap("draft");
  log(`draft style: ${await page.getByRole("textbox", { name: "Style" }).inputValue().catch(() => "?")}`);
  await page.getByRole("button", { name: "Choose a provider" }).click();
  await until("provider list", () => visible(page.getByRole("button", { name: `Choose ${PROVIDER}` })), 60_000);
  await snap("providers");
  await page.getByRole("button", { name: `Choose ${PROVIDER}` }).click();
}

async function walletToPay() {
  let last = "";
  let toppedUp = false;
  let opened = false;
  const end = Date.now() + 20 * 60_000;
  while (Date.now() < end) {
    const t = await title();
    if (t !== last) {
      log(`wallet: ${t}`);
      last = t;
      await snap(`wallet-${t.split("|").pop().trim().replace(/\W+/g, "-").slice(0, 40)}`);
    }
    if (await visible(page.getByRole("button", { name: /^Pay \d+ CKB$/ }))) return log("pay screen");
    if (/Something got stuck|can't be paid/.test(t)) throw new Error(`wallet error: ${await page.locator("[role=alert]").allInnerTexts()}`);
    if (!toppedUp && (await visible(page.getByRole("button", { name: "Top me up" })))) {
      toppedUp = true;
      log("click Top me up (real faucet)");
      await page.getByRole("button", { name: "Top me up" }).click();
    }
    if (!opened && (await visible(page.getByRole("button", { name: "Open channel" })))) {
      opened = true;
      log("click Open channel");
      await page.getByRole("button", { name: "Open channel" }).click();
    }
    if (await visible(page.getByRole("button", { name: "Check my balance" }))) {
      throw new Error(`top-up problem: ${await page.locator(".warn").allInnerTexts()}`);
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("wallet did not reach the pay screen in 20 min");
}

async function payAndRender({ expectUnlock = true } = {}) {
  const pay = page.getByRole("button", { name: /^Pay \d+ CKB$/ });
  log(`click ${await pay.innerText()}`);
  await pay.click();
  await until("rendering", () => visible(page.getByRole("heading", { name: "Rendering your song" })), 120_000);
  await snap("rendering");
  if (!expectUnlock) return;
  await until("preview playable or unlocked", async () =>
    (await page.getByTestId("preview-audio").getAttribute("src", { timeout: 500 }).then((s) => !!s?.startsWith("blob:")).catch(() => false)) ||
    (await visible(page.getByRole("heading", { name: "Unlocked" }))), 15 * 60_000);
  await snap("preview");
  await until("unlocked", () => visible(page.getByRole("heading", { name: "Unlocked" })), 5 * 60_000);
  await until("full audio", () => page.getByTestId("full-audio").getAttribute("src", { timeout: 500 }).then((s) => !!s?.startsWith("blob:")).catch(() => false), 120_000);
  await snap("unlocked");
}

async function iterate() {
  log("click New version");
  await page.getByRole("button", { name: /^New version/ }).click();
  await until("7 credits left", () => visible(page.getByText("7 credits left")), 120_000);
  await until("iteration 1 audio", () => page.getByTestId("iteration-1-audio").getAttribute("src", { timeout: 500 }).then((s) => !!s?.startsWith("blob:")).catch(() => false), 15 * 60_000);
  await snap("iteration");
}

const fullCover = () => page.getByAltText("Cover art, full size");
async function unlockCover(n) {
  await page.getByRole("button", { name: `Cover option ${n}` }).click();
  const unlock = page.getByRole("button", { name: /^Unlock full size/ });
  log(`cover ${n}: click ${await unlock.innerText()}`);
  const t = Date.now();
  await unlock.click();
  await until(`cover ${n} unlocked`, () => fullCover().getAttribute("src", { timeout: 500 }).then((x) => !!x?.startsWith("blob:")).catch(() => false), 5 * 60_000);
  log(`cover ${n}: unlock to decrypted image ${((Date.now() - t) / 1000).toFixed(1)} s`);
  await snap(`cover-${n}-unlocked`);
}

async function covers() {
  const create = page.getByRole("button", { name: "Create cover art" });
  await until("cover card", () => visible(create), 60_000);
  const t = Date.now();
  log("click Create cover art");
  await create.click();
  await until("four previews", async () => (await page.getByRole("button", { name: /^Cover option \d$/ }).count()) === 4 &&
    (await page.locator(".cover-grid img").evaluateAll((els) => els.length === 4 && els.every((e) => e.src.startsWith("blob:") && e.naturalWidth > 0))), 15 * 60_000);
  log(`covers: create to four previews ${((Date.now() - t) / 1000).toFixed(1)} s`);
  await snap("cover-previews");
  await unlockCover(1);
  log("reload");
  await page.reload();
  await afterReload();
}

// A reload lands on "Your songs": open the song again, then the paid cover must come back
// from the node's stored key with no new payment, and a second cover must unlock.
async function afterReload() {
  const row = page.getByRole("button", { name: new RegExp(PROVIDER) });
  await until("your songs", () => visible(row), 60_000);
  await row.first().click();
  await until("cover 1 unlocks again after reload, no payment", () => fullCover().getAttribute("src", { timeout: 500 }).then((x) => !!x?.startsWith("blob:")).catch(() => false), 5 * 60_000);
  await snap("cover-after-reload");
  await unlockCover(3);
}

// What the tab is holding: JS heap, plus everything (wasm memory included) where the page can measure it.
async function memory(label) {
  const m = await page.evaluate(async () => {
    const mb = (n) => Math.round(n / 1048576);
    let total = null;
    try { if (crossOriginIsolated && performance.measureUserAgentSpecificMemory) total = mb((await performance.measureUserAgentSpecificMemory()).bytes); } catch { /* not available */ }
    return { heapMb: performance.memory ? mb(performance.memory.usedJSHeapSize) : null, totalMb: total,
      audio: document.querySelectorAll("audio").length, imgs: document.querySelectorAll("img").length };
  }).catch((e) => ({ error: e.message }));
  log(`memory ${label}: ${JSON.stringify(m)}`);
}

// Several songs in ONE tab, the way a phone session goes: song, covers, one cover unlock, "Start a new song".
async function marathon(rounds) {
  const ideas = ["a lighthouse keeper watching the aurora over a cold sea", "a train driver humming on the last run before dawn",
    "a baker counting stars through the flour dust", "a diver who finds a piano on the sea floor"];
  for (let i = 0; i < rounds; i++) {
    log(`=== round ${i + 1} of ${rounds}`);
    await memory(`round ${i + 1} start`);
    await ideaToProvider(ideas[i % ideas.length]);
    await memory(`round ${i + 1} drafted`);
    await walletToPay();
    await payAndRender();
    await memory(`round ${i + 1} unlocked`);
    const create = page.getByRole("button", { name: "Create cover art" });
    await until("cover card", () => visible(create), 60_000);
    await create.click();
    await until("four previews", async () => (await page.getByRole("button", { name: /^Cover option \d$/ }).count()) === 4, 15 * 60_000);
    await unlockCover(1);
    await memory(`round ${i + 1} cover unlocked`);
    if (i + 1 < rounds) await page.getByRole("button", { name: "Start a new song" }).first().click();
  }
}

const systemctl = (verb, unit) => {
  log(`systemctl --user ${verb} ${unit}`);
  execFileSync("systemctl", ["--user", verb, unit], { stdio: "inherit" });
};

try {
  await page.goto(SITE);
  if (mode === "full") {
    await ideaToProvider("a night owl fixing an old radio at 3am while the city sleeps");
    await walletToPay();
    await snap("pay");
    await payAndRender();
    await iterate();
  } else if (mode === "cover") {
    await ideaToProvider("a lighthouse keeper watching the aurora over a cold sea");
    await walletToPay();
    await snap("pay");
    await payAndRender();
    await covers();
  } else if (mode === "marathon") {
    await marathon(Number(process.env.ROUNDS ?? 3));
  } else if (mode === "cover-resume") {
    await afterReload();
  } else if (mode === "drill") {
    await ideaToProvider("a lighthouse keeper who forgets the light one stormy night");
    await walletToPay();
    await payAndRender({ expectUnlock: false });
    // Let the render get going on the GPU, then take the broker away.
    await page.waitForTimeout(Number(process.env.DRILL_DELAY_S ?? 30) * 1000);
    systemctl("stop", "mucelent-broker");
    const refunded = () => visible(page.getByText("Render failed — your payment was returned"));
    const waitS = Number(process.env.DRILL_REFUND_WAIT_S ?? 300);
    let sawRefund = false;
    try {
      await until("refunded copy", refunded, waitS * 1000);
      sawRefund = true;
      await snap("refunded");
    } catch {
      log(`NO REFUND within ${waitS}s of stopping the broker (title: ${await title()})`);
    }
    systemctl("start", "mucelent-broker");
    if (!sawRefund) {
      // Record what the stranded request does once the broker is back.
      await until("stranded request resolves (refund or unlock)", async () =>
        (await refunded()) || (await visible(page.getByRole("heading", { name: "Unlocked" }))), 15 * 60_000);
      log(`stranded request ended as: ${await title()}`);
      await snap("stranded-outcome");
    }
    await page.waitForTimeout(5000);
    await page.goto(SITE);
    await ideaToProvider("a tram that keeps running after the last stop");
    if (process.env.DRILL_RECOVERY === "draft") {
      // Lighter recovery check (no second payment): a real draft through the restarted broker
      // and the provider listed as choosable again.
      log("recovery: draft through the restarted broker works, provider choosable");
      await snap("recovered");
    } else {
      await walletToPay();
      await payAndRender();
    }
  }
  log("DONE");
} catch (e) {
  log(`FAILED: ${e.message}`);
  await snap("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  await ctx.close();
}
