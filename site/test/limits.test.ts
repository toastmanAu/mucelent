import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LimitStore } from "../src/limits.js";

const DAY = 24 * 60 * 60 * 1000;
const store = () => new LimitStore(join(mkdtempSync(join(tmpdir(), "mucelent-limits-")), "limits.sqlite"));

describe("LimitStore", () => {
  it("funds a node pubkey once, ever", () => {
    const s = store();
    expect(s.reserve("02aa", "1.1.1.1", 0).ok).toBe(true);
    expect(s.reserve("02aa", "2.2.2.2", 10 * DAY)).toEqual({ ok: false, reason: "node_already_funded" });
  });

  it("allows three top-ups per IP per rolling 24 h", () => {
    const s = store();
    for (const k of ["02a1", "02a2", "02a3"]) expect(s.reserve(k, "1.1.1.1", 1000).ok).toBe(true);
    expect(s.reserve("02a4", "1.1.1.1", 2000)).toEqual({ ok: false, reason: "ip_daily_limit" });
    expect(s.reserve("02a4", "9.9.9.9", 2000).ok).toBe(true);
    expect(s.reserve("02a5", "1.1.1.1", 1000 + DAY).ok).toBe(true);
  });

  it("release frees both limits; confirm keeps them", () => {
    const s = store();
    const r = s.reserve("02aa", "1.1.1.1", 0);
    if (!r.ok) throw new Error("expected ok");
    s.release(r.id);
    const r2 = s.reserve("02aa", "1.1.1.1", 0);
    if (!r2.ok) throw new Error("expected ok after release");
    s.confirm(r2.id, "0x" + "cd".repeat(32));
    expect(s.reserve("02aa", "1.1.1.1", 0).ok).toBe(false);
  });

  it("persists across reopen", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mucelent-limits-")), "limits.sqlite");
    new LimitStore(path).reserve("02aa", "1.1.1.1", 0);
    expect(new LimitStore(path).reserve("02aa", "1.1.1.1", 0).ok).toBe(false);
  });
});
