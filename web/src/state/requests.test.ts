import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { RequestsDb } from "./requests";

const entry = (requestId: string, createdAt: number) => ({
  providerUrl: "https://prov.example", requestId, paymentHash: "0x" + "ab".repeat(32),
  invoice: "fibt1xyz", createdAt,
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

  it("markDone removes from listOpen but keeps the record", async () => {
    const db = await RequestsDb.open(name);
    await db.save(entry("a", 1));
    await db.save(entry("b", 2));
    await db.markDone("a");
    expect((await db.listOpen()).map((e) => e.requestId)).toEqual(["b"]);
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
    expect(await b.listOpen()).toEqual([{ ...entry("a", 1), done: false }]);
    b.close();
  });

  it("stores only the allowed fields (never a key or preimage)", async () => {
    const db = await RequestsDb.open(name);
    await db.save({ ...entry("a", 1), preimage: "0xdead", k: "0xbeef" } as never);
    const [e] = await db.listOpen();
    expect(Object.keys(e ?? {}).sort()).toEqual(
      ["createdAt", "done", "invoice", "paymentHash", "providerUrl", "requestId"]);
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
