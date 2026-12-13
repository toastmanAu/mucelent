import { openDB, type DBSchema, type IDBPDatabase } from "idb";

/**
 * The listener's paid requests, so a reload can resume watching a paid invoice and an unlocked
 * song (and its remaining credits) stays reachable. A row closes (done) only on a refund, a bad
 * key or an explicit Remove. Never put K (the preimage) here: on every visit it is asked of the
 * paying node again, which persists its payments.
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
  /** A short name for the song (from the listener's idea), shown in "Your songs". */
  title?: string;
}
const MAX_TITLE = 80;
/** A string of at most MAX_TITLE UTF-16 units, never ending in half a character. */
const cleanTitle = (t: unknown): string => {
  if (typeof t !== "string") return "";
  let out = "";
  for (const ch of t.trim()) {
    if (out.length + ch.length > MAX_TITLE) break;
    out += ch;
  }
  return out;
};

export interface StoredRequest extends SavedRequest {
  done: boolean;
  /** The song was unlocked once: the app starts on the "Your songs" list instead of opening it. */
  unlocked: boolean;
}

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
      title: cleanTitle(r.title) || cleanTitle(existing?.title),
      done: existing?.done ?? false,
      unlocked: existing?.unlocked === true,
    };
    await tx.store.put(row);
    await tx.done;
  }

  async listOpen(): Promise<StoredRequest[]> {
    const all = await this.db.getAll("requests");
    // Rows from before paidVia existed were all paid by the browser node.
    return all.filter((r) => !r.done)
      .map((r) => ({
        ...r, paidVia: r.paidVia === "byo" ? "byo" as const : "browser" as const, byoUrl: r.byoUrl ?? null,
        unlocked: r.unlocked === true, title: cleanTitle(r.title),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Close a row: a refund, a bad key, or the listener's explicit Remove. */
  async markDone(requestId: string): Promise<void> {
    await this.patch(requestId, { done: true });
  }

  /** The song was unlocked: it stays open (credits may be left), but no longer auto-opens. */
  async markUnlocked(requestId: string): Promise<void> {
    await this.patch(requestId, { unlocked: true });
  }

  private async patch(requestId: string, change: Partial<Pick<StoredRequest, "done" | "unlocked">>): Promise<void> {
    const tx = this.db.transaction("requests", "readwrite");
    const row = await tx.store.get(requestId);
    if (row) await tx.store.put({ ...row, ...change });
    await tx.done;
  }

  close(): void {
    this.db.close();
  }
}
