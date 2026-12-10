import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const NODE_LIMIT = 1; // a node pubkey is funded once, ever
export const IP_LIMIT = 3; // per rolling window
export const IP_WINDOW_MS = 24 * 60 * 60 * 1000;

export type LimitReason = "node_already_funded" | "ip_daily_limit";
export type Reservation = { ok: true; id: number } | { ok: false; reason: LimitReason };

/**
 * Top-up limits in SQLite. A row is a reservation (tx_hash NULL) or a confirmed payout.
 * Both count against the limits, so a reservation blocks a second payout while its send is
 * in flight or its outcome is unknown.
 */
export class LimitStore {
  private readonly db: Database.Database;
  private readonly reserveTx: (nodePubkey: string, ip: string, now: number) => Reservation;

  constructor(path: string) {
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
    `);
    const byNode = this.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM topups WHERE node_pubkey = ?");
    const byIp = this.db.prepare<[string, number], { n: number }>(
      "SELECT COUNT(*) AS n FROM topups WHERE ip = ? AND created_at > ?",
    );
    const insert = this.db.prepare("INSERT INTO topups (node_pubkey, ip, created_at) VALUES (?, ?, ?)");
    const tx = this.db.transaction((nodePubkey: string, ip: string, now: number): Reservation => {
      if (byNode.get(nodePubkey)!.n >= NODE_LIMIT) return { ok: false, reason: "node_already_funded" };
      if (byIp.get(ip, now - IP_WINDOW_MS)!.n >= IP_LIMIT) return { ok: false, reason: "ip_daily_limit" };
      return { ok: true, id: Number(insert.run(nodePubkey, ip, now).lastInsertRowid) };
    });
    // IMMEDIATE takes the write lock before the reads, so a second process cannot interleave.
    this.reserveTx = (nodePubkey, ip, now) => tx.immediate(nodePubkey, ip, now);
  }

  /** Check both limits and insert a reservation, atomically. */
  reserve(nodePubkey: string, ip: string, now: number): Reservation {
    return this.reserveTx(nodePubkey, ip, now);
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
