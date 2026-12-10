import { openDB, type DBSchema, type IDBPDatabase } from "idb";

/**
 * Pending/open requests, so a reload can resume watching a paid invoice.
 * Never put K (the preimage) here: it is learned only after settle and handled by the unlock code.
 */
export type PaidVia = "browser" | "byo";

export interface SavedRequest {
  providerUrl: string;
  requestId: string;
  paymentHash: string;
  invoice: string;
  createdAt: number;
  /** Which node pays: the in-browser one, or the listener's own fnn (only it can learn K then). */
  paidVia: PaidVia;
  /** The BYO node's RPC URL, never its token. Null for the browser node. */
  byoUrl: string | null;
}
export interface StoredRequest extends SavedRequest { done: boolean }

interface Schema extends DBSchema {
  requests: { key: string; value: StoredRequest };
}

export class RequestsDb {
  private constructor(private readonly db: IDBPDatabase<Schema>) {}

  static async open(name = "mucelent-requests"): Promise<RequestsDb> {
    const db = await openDB<Schema>(name, 1, {
      upgrade(d) { d.createObjectStore("requests", { keyPath: "requestId" }); },
    });
    return new RequestsDb(db);
  }

  async save(r: SavedRequest): Promise<void> {
    // Copy fields explicitly so stray properties (a key, a preimage) can never be persisted.
    // One readwrite transaction: an id already marked done stays done.
    const tx = this.db.transaction("requests", "readwrite");
    const existing = await tx.store.get(r.requestId);
    const paidVia: PaidVia = r.paidVia === "byo" ? "byo" : "browser";
    const row: StoredRequest = {
      providerUrl: r.providerUrl, requestId: r.requestId, paymentHash: r.paymentHash,
      invoice: r.invoice, createdAt: r.createdAt, paidVia,
      byoUrl: paidVia === "byo" && typeof r.byoUrl === "string" ? r.byoUrl : null,
      done: existing?.done ?? false,
    };
    await tx.store.put(row);
    await tx.done;
  }

  async listOpen(): Promise<StoredRequest[]> {
    const all = await this.db.getAll("requests");
    // Rows from before paidVia existed were all paid by the browser node.
    return all.filter((r) => !r.done)
      .map((r) => ({ ...r, paidVia: r.paidVia === "byo" ? "byo" as const : "browser" as const, byoUrl: r.byoUrl ?? null }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async markDone(requestId: string): Promise<void> {
    const tx = this.db.transaction("requests", "readwrite");
    const row = await tx.store.get(requestId);
    if (row) await tx.store.put({ ...row, done: true });
    await tx.done;
  }

  close(): void {
    this.db.close();
  }
}
