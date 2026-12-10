import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const NODE_LIMIT = 1; // a node pubkey is funded once, ever
export const LOCK_LIMIT = 1; // a recipient lock (address) is funded once, ever
export const IP_LIMIT = 3; // per rolling window
export const IP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const GLOBAL_DAILY_LIMIT = 40; // all payouts, per rolling window

export type LimitReason = "node_already_funded" | "address_already_funded" | "ip_daily_limit" | "faucet_daily_limit";

export interface LimitOptions {
  /** Payouts across all clients per rolling 24 h. */
  globalDailyLimit?: number;
}
export type Reservation = { ok: true; id: number } | { ok: false; reason: LimitReason };

/**
 * Top-up limits in SQLite. A row is a reservation (tx_hash NULL) or a confirmed payout.
 * Both count against the limits, so a reservation blocks a second payout while its send is
 * in flight or its outcome is unknown.
 */
export class LimitStore {
  private readonly db: Database.Database;
  private readonly reserveTx: (nodePubkey: string, lockHash: string, ip: string, now: number) => Reservation;

  constructor(path: string, opts: LimitOptions = {}) {
    const globalLimit = opts.globalDailyLimit ?? GLOBAL_DAILY_LIMIT;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS topups (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        node_pubkey TEXT    NOT NULL,
        ip          TEXT    NOT NULL,
        created_at  INTEGER NOT NULL,
        tx_hash     TEXT
      );
      CREATE INDEX IF NOT EXISTS topups_node ON topups (node_pubkey);
      CREATE INDEX IF NOT EXISTS topups_ip ON topups (ip, created_at);
      CREATE INDEX IF NOT EXISTS topups_time ON topups (created_at);
    `);
    // Databases from before the per-address limit have no lock column; their rows stay NULL.
    const cols = this.db.prepare<[], { name: string }>("PRAGMA table_info(topups)").all();
    if (!cols.some((c) => c.name === "lock_hash")) this.db.exec("ALTER TABLE topups ADD COLUMN lock_hash TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS topups_lock ON topups (lock_hash)");
    const byNode = this.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM topups WHERE node_pubkey = ?");
    const byIp = this.db.prepare<[string, number], { n: number }>(
      "SELECT COUNT(*) AS n FROM topups WHERE ip = ? AND created_at > ?",
    );
    const byLock = this.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM topups WHERE lock_hash = ?");
    const recent = this.db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM topups WHERE created_at > ?");
    const insert = this.db.prepare("INSERT INTO topups (node_pubkey, lock_hash, ip, created_at) VALUES (?, ?, ?, ?)");
    const tx = this.db.transaction((nodePubkey: string, lockHash: string, ip: string, now: number): Reservation => {
      if (byNode.get(nodePubkey)!.n >= NODE_LIMIT) return { ok: false, reason: "node_already_funded" };
      if (byLock.get(lockHash)!.n >= LOCK_LIMIT) return { ok: false, reason: "address_already_funded" };
      if (byIp.get(ip, now - IP_WINDOW_MS)!.n >= IP_LIMIT) return { ok: false, reason: "ip_daily_limit" };
      if (recent.get(now - IP_WINDOW_MS)!.n >= globalLimit) return { ok: false, reason: "faucet_daily_limit" };
      return { ok: true, id: Number(insert.run(nodePubkey, lockHash, ip, now).lastInsertRowid) };
    });
    // IMMEDIATE takes the write lock before the reads, so a second process cannot interleave.
    this.reserveTx = (nodePubkey, lockHash, ip, now) => tx.immediate(nodePubkey, lockHash, ip, now);
  }

  /** Check every limit and insert a reservation, atomically. `lockHash` is the recipient lock's hash. */
  reserve(nodePubkey: string, lockHash: string, ip: string, now: number): Reservation {
    return this.reserveTx(nodePubkey, lockHash.toLowerCase(), ip, now);
  }

  /** Delete a reservation. Only for failures proven to have happened before broadcast. */
  release(id: number): void {
    this.db.prepare("DELETE FROM topups WHERE id = ? AND tx_hash IS NULL").run(id);
  }

  confirm(id: number, txHash: string): void {
    this.db.prepare("UPDATE topups SET tx_hash = ? WHERE id = ?").run(txHash, id);
  }

  close(): void {
    this.db.close();
  }
}
