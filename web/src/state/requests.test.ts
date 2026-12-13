import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { RequestsDb } from "./requests";

const entry = (requestId: string, createdAt: number) => ({
  providerUrl: "https://prov.example", requestId, paymentHash: "0x" + "ab".repeat(32),
  invoice: "fibt1xyz", createdAt, paidVia: "browser" as const, byoUrl: null,
});

let n = 0;
let name: string;
beforeEach(() => { name = `test-${n++}`; });

describe("RequestsDb", () => {
  it("saves and lists open requests newest first", async () => {
    const db = await RequestsDb.open(name);
    await db.save(entry("a", 1));
    await db.save(entry("c", 3));
    await db.save(entry("b", 2));
    expect((await db.listOpen()).map((e) => e.requestId)).toEqual(["c", "b", "a"]);
    db.close();
  });

  it("keeps a short title for the song, and nothing longer than 80 characters", async () => {
    const db = await RequestsDb.open(name);
    await db.save({ ...entry("a", 1), title: "  A night drive  " });
    await db.save({ ...entry("b", 2), title: "x".repeat(500) });
    await db.save({ ...entry("c", 3), title: 42 as never });
    const rows = await db.listOpen();
    expect(rows.map((r) => r.title)).toEqual(["", "x".repeat(80), "A night drive"]);
    await db.save({ ...entry("d", 0), title: "x".repeat(79) + "🎵" });
    expect((await db.listOpen()).find((r) => r.requestId === "d")?.title).toBe("x".repeat(79));
    // saving again without a title (a retry) keeps the one already stored
    await db.save(entry("a", 1));
    expect((await db.listOpen()).find((r) => r.requestId === "a")?.title).toBe("A night drive");
    db.close();
  });

  it("markDone removes from listOpen but keeps the record", async () => {
    const db = await RequestsDb.open(name);
    await db.save(entry("a", 1));
    await db.save(entry("b", 2));
    await db.markDone("a");
    expect((await db.listOpen()).map((e) => e.requestId)).toEqual(["b"]);
    db.close();
  });

  it("an unlocked song stays open (it has credits left); markUnlocked survives a re-save", async () => {
    const db = await RequestsDb.open(name);
    await db.save(entry("a", 1));
    await db.markUnlocked("a");
    await db.save(entry("a", 1));
    const [row] = await db.listOpen();
    expect(row).toMatchObject({ requestId: "a", unlocked: true, done: false });
    await db.markDone("a"); // an explicit Remove
    expect(await db.listOpen()).toEqual([]);
    await expect(db.markUnlocked("nope")).resolves.toBeUndefined();
    db.close();
  });

  it("markDone on an unknown id is a no-op", async () => {
    const db = await RequestsDb.open(name);
    await expect(db.markDone("nope")).resolves.toBeUndefined();
    db.close();
  });

  it("survives reopening", async () => {
    const a = await RequestsDb.open(name);
    await a.save(entry("a", 1));
    a.close();
    const b = await RequestsDb.open(name);
    expect(await b.listOpen()).toEqual([{ ...entry("a", 1), done: false, unlocked: false, title: "" }]);
    b.close();
  });

  it("stores only the allowed fields (never a key or preimage)", async () => {
    const db = await RequestsDb.open(name);
    await db.save({ ...entry("a", 1), paidVia: "byo", byoUrl: "http://127.0.0.1:8227", token: "biscuit", preimage: "0xdead", k: "0xbeef" } as never);
    const [e] = await db.listOpen();
    expect(Object.keys(e ?? {}).sort()).toEqual(
      ["byoUrl", "createdAt", "done", "invoice", "paidVia", "paymentHash", "providerUrl", "requestId", "title", "unlocked"]);
    expect(e).toMatchObject({ paidVia: "byo", byoUrl: "http://127.0.0.1:8227" });
    expect(JSON.stringify(e)).not.toMatch(/biscuit|dead|beef/);
    db.close();
  });

  it("never keeps a BYO URL on a browser-paid row, and reads old rows as browser-paid", async () => {
    const db = await RequestsDb.open(name);
    await db.save({ ...entry("a", 1), byoUrl: "http://x" });
    await db.save({ providerUrl: "p", requestId: "old", paymentHash: "h", invoice: "i", createdAt: 0 } as never);
    const rows = await db.listOpen();
    expect(rows.find((r) => r.requestId === "a")).toMatchObject({ paidVia: "browser", byoUrl: null });
    expect(rows.find((r) => r.requestId === "old")).toMatchObject({ paidVia: "browser", byoUrl: null });
    db.close();
  });

  it("saving the same requestId again overwrites the record", async () => {
    const db = await RequestsDb.open(name);
    await db.save(entry("a", 1));
    await db.save(entry("a", 5));
    const l = await db.listOpen();
    expect(l).toHaveLength(1);
    expect(l[0]?.createdAt).toBe(5);
    db.close();
  });

  it("save after markDone keeps the request done", async () => {
    const db = await RequestsDb.open(name);
    await db.save(entry("a", 1));
    await db.markDone("a");
    await db.save(entry("a", 2));
    expect(await db.listOpen()).toEqual([]);
    db.close();
  });
});
