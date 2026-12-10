import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { LimitStore } from "../src/limits.js";

const DAY = 24 * 60 * 60 * 1000;
const store = (opts?: { globalDailyLimit?: number }) =>
  new LimitStore(join(mkdtempSync(join(tmpdir(), "mucelent-limits-")), "limits.sqlite"), opts);
let lockN = 0;
/** A fresh recipient lock hash per call unless one is given. */
const L = () => `0x${(++lockN).toString(16).padStart(64, "0")}`;

describe("LimitStore", () => {
  it("funds a node pubkey once, ever", () => {
    const s = store();
    expect(s.reserve("02aa", L(), "1.1.1.1", 0).ok).toBe(true);
    expect(s.reserve("02aa", L(), "2.2.2.2", 10 * DAY)).toEqual({ ok: false, reason: "node_already_funded" });
  });

  it("allows three top-ups per IP per rolling 24 h", () => {
    const s = store();
    for (const k of ["02a1", "02a2", "02a3"]) expect(s.reserve(k, L(), "1.1.1.1", 1000).ok).toBe(true);
    expect(s.reserve("02a4", L(), "1.1.1.1", 2000)).toEqual({ ok: false, reason: "ip_daily_limit" });
    expect(s.reserve("02a4", L(), "9.9.9.9", 2000).ok).toBe(true);
    expect(s.reserve("02a5", L(), "1.1.1.1", 1000 + DAY).ok).toBe(true);
  });

  it("release frees both limits; confirm keeps them", () => {
    const s = store();
    const r = s.reserve("02aa", L(), "1.1.1.1", 0);
    if (!r.ok) throw new Error("expected ok");
    s.release(r.id);
    const r2 = s.reserve("02aa", L(), "1.1.1.1", 0);
    if (!r2.ok) throw new Error("expected ok after release");
    s.confirm(r2.id, "0x" + "cd".repeat(32));
    expect(s.reserve("02aa", L(), "1.1.1.1", 0).ok).toBe(false);
  });

  it("persists across reopen", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mucelent-limits-")), "limits.sqlite");
    new LimitStore(path).reserve("02aa", "0x" + "ee".repeat(32), "1.1.1.1", 0);
    expect(new LimitStore(path).reserve("02aa", L(), "1.1.1.1", 0).ok).toBe(false);
    expect(new LimitStore(path).reserve("02bb", "0x" + "ee".repeat(32), "2.2.2.2", 0)).toEqual(
      { ok: false, reason: "address_already_funded" });
  });

  it("funds a recipient lock once, ever, whatever the node key or IP", () => {
    const s = store();
    const lock = L();
    expect(s.reserve("02aa", lock, "1.1.1.1", 0).ok).toBe(true);
    expect(s.reserve("02bb", lock, "2.2.2.2", 30 * DAY)).toEqual({ ok: false, reason: "address_already_funded" });
  });

  it("caps payouts across all clients per rolling 24 h (default 40)", () => {
    const s = store();
    for (let i = 0; i < 40; i++) expect(s.reserve(`02g${i}`, L(), `10.0.${i}.1`, 1000).ok).toBe(true);
    expect(s.reserve("02gx", L(), "10.9.9.9", 2000)).toEqual({ ok: false, reason: "faucet_daily_limit" });
    expect(s.reserve("02gy", L(), "10.9.9.9", 1000 + DAY).ok).toBe(true);
  });

  it("the global cap is configurable and counts reservations, not just confirmed payouts", () => {
    const s = store({ globalDailyLimit: 2 });
    expect(s.reserve("02a1", L(), "1.1.1.1", 0).ok).toBe(true);
    expect(s.reserve("02a2", L(), "2.2.2.2", 0).ok).toBe(true);
    expect(s.reserve("02a3", L(), "3.3.3.3", 0)).toEqual({ ok: false, reason: "faucet_daily_limit" });
  });

  it("adds the lock column to a database created before it existed", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mucelent-limits-")), "limits.sqlite");
    const old = new Database(path);
    old.exec("CREATE TABLE topups (id INTEGER PRIMARY KEY AUTOINCREMENT, node_pubkey TEXT NOT NULL, ip TEXT NOT NULL, created_at INTEGER NOT NULL, tx_hash TEXT)");
    old.prepare("INSERT INTO topups (node_pubkey, ip, created_at, tx_hash) VALUES ('02old', '1.1.1.1', 0, NULL)").run();
    old.close();
    const s = new LimitStore(path);
    expect(s.reserve("02old", L(), "9.9.9.9", 0)).toEqual({ ok: false, reason: "node_already_funded" });
    const lock = L();
    expect(s.reserve("02new", lock, "9.9.9.9", 0).ok).toBe(true);
    expect(s.reserve("02new2", lock, "8.8.8.8", 0)).toEqual({ ok: false, reason: "address_already_funded" });
  });
});
