"""Cover art sets and their four options, on the provider's sqlite file.

A set is rendered once per request, with one retry if the render fails. Each option (index
0-3) is a row with its own state:

    pending -> ready -> invoiced -> settled
                  ^         |
                  +---------+   (the invoice expired or was cancelled)
    pending -> failed -> pending   (the set's one retry)

The option key K is secret until its own payment settles: it lives in its own column, is never
part of Cover, and never appears in any repr or error message. Rows that are `invoiced` or
`settled` are never replaced by a retry.
"""
from __future__ import annotations

import contextlib
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from . import crypto
from .store import IllegalTransition, NotFound

COVER_COUNT = 4
MAX_ATTEMPTS = 2  # the first render and one retry

SetState = Literal["none", "making", "ready", "failed", "unavailable"]
CoverState = Literal["pending", "ready", "invoiced", "settled", "failed"]

# Moves made through transition(); the others have their own methods (mark_ready, set_invoice,
# mark_set_failed, start_set) because they carry data or act on the whole set.
_ALLOWED: dict[str, tuple[str, ...]] = {
    "invoiced": ("settled", "ready"),
}


class SetExists(Exception):
    """A set for this request is already being made or is ready."""


class SetFailedFinal(Exception):
    """The set failed twice: no more attempts."""


@dataclass(frozen=True)
class Cover:
    request_id: str
    index: int
    state: str
    payment_hash: str | None
    preview_path: str | None
    plain_path: str | None
    blob_path: str | None
    settle_failures: int
    invoiced_at: float | None
    invoice_address: str | None


_SCHEMA = """
CREATE TABLE IF NOT EXISTS cover_sets (
  request_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL, job_state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS covers (
  request_id TEXT NOT NULL, idx INTEGER NOT NULL, state TEXT NOT NULL,
  payment_hash TEXT, k BLOB, preview_path TEXT, plain_path TEXT, blob_path TEXT,
  settle_failures INTEGER NOT NULL DEFAULT 0, invoiced_at REAL, invoice_address TEXT,
  PRIMARY KEY (request_id, idx));
"""
_COLS = ("request_id, idx, state, payment_hash, preview_path, plain_path, blob_path,"
         " settle_failures, invoiced_at, invoice_address")


class CoverStore:
    def __init__(self, conn_or_path: sqlite3.Connection | str | Path):
        self._lock = threading.Lock()
        if isinstance(conn_or_path, sqlite3.Connection):
            self._db = conn_or_path
        else:
            self._db = sqlite3.connect(str(Path(conn_or_path)), check_same_thread=False,
                                       isolation_level=None)
            self._db.execute("PRAGMA journal_mode=WAL")
        self._db.executescript(_SCHEMA)

    def __repr__(self) -> str:
        return "CoverStore()"

    def close(self) -> None:
        self._db.close()

    @contextlib.contextmanager
    def _tx(self):
        """BEGIN IMMEDIATE ... COMMIT, or ROLLBACK on any error. Call with self._lock held."""
        self._db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        self._db.execute("COMMIT")

    # ---- the set ---------------------------------------------------------------

    def start_set(self, rid: str) -> int:
        """Begin making the set; returns the attempt number (1, or 2 for the retry)."""
        with self._lock, self._tx():
            row = self._db.execute(
                "SELECT attempts, job_state FROM cover_sets WHERE request_id=?", (rid,)).fetchone()
            if row is None:
                self._db.execute("INSERT INTO cover_sets VALUES (?, 1, 'making')", (rid,))
                self._db.executemany(
                    "INSERT INTO covers (request_id, idx, state) VALUES (?, ?, 'pending')",
                    [(rid, i) for i in range(COVER_COUNT)])
                return 1
            attempts, job_state = row
            if job_state != "failed":
                raise SetExists(rid)
            if attempts >= MAX_ATTEMPTS:
                raise SetFailedFinal(rid)
            self._db.execute(
                "UPDATE cover_sets SET attempts=?, job_state='making' WHERE request_id=?",
                (attempts + 1, rid))
            self._db.execute(
                "UPDATE covers SET state='pending' WHERE request_id=? AND state='failed'", (rid,))
            return attempts + 1

    def undo_start(self, rid: str) -> None:
        """Take back the start_set just made (its broker job was never submitted)."""
        with self._lock, self._tx():
            row = self._db.execute(
                "SELECT attempts FROM cover_sets WHERE request_id=? AND job_state='making'",
                (rid,)).fetchone()
            if row is None:
                raise IllegalTransition(f"{rid}: no cover set being made")
            if row[0] <= 1:
                self._db.execute("DELETE FROM covers WHERE request_id=? AND state='pending'",
                                 (rid,))
                self._db.execute("DELETE FROM cover_sets WHERE request_id=?", (rid,))
            else:
                self._fail_set_locked(rid, attempts=row[0] - 1)

    def mark_set_failed(self, rid: str) -> None:
        """The render failed or was lost: rows not yet ready, and ready ones, become failed."""
        with self._lock, self._tx():
            row = self._db.execute(
                "SELECT attempts FROM cover_sets WHERE request_id=? AND job_state='making'",
                (rid,)).fetchone()
            if row is None:
                raise IllegalTransition(f"{rid}: no cover set being made")
            self._fail_set_locked(rid, attempts=row[0])

    def _fail_set_locked(self, rid: str, *, attempts: int) -> None:
        self._db.execute(
            "UPDATE cover_sets SET attempts=?, job_state='failed' WHERE request_id=?",
            (attempts, rid))
        self._db.execute(
            "UPDATE covers SET state='failed' WHERE request_id=? AND state IN ('pending','ready')",
            (rid,))

    def set_state(self, rid: str) -> SetState:
        with self._lock:
            row = self._db.execute(
                "SELECT attempts, job_state FROM cover_sets WHERE request_id=?", (rid,)).fetchone()
        if row is None:
            return "none"
        attempts, job_state = row
        if job_state == "failed" and attempts >= MAX_ATTEMPTS:
            return "unavailable"
        return job_state

    def making_sets(self) -> list[str]:
        with self._lock:
            rows = self._db.execute(
                "SELECT request_id FROM cover_sets WHERE job_state='making'").fetchall()
        return [r[0] for r in rows]

    # ---- the options -------------------------------------------------------------

    def mark_ready(self, rid: str, idx: int, preview_path, plain_path) -> bool:
        """Attach a pending option's images. Returns False (and changes nothing) for a row that
        is not pending, so a retry never replaces an invoiced or settled option. The set is ready
        once no option is pending."""
        with self._lock, self._tx():
            cur = self._db.execute(
                "UPDATE covers SET state='ready', preview_path=?, plain_path=?"
                " WHERE request_id=? AND idx=? AND state='pending'",
                (str(preview_path), str(plain_path), rid, idx))
            if cur.rowcount != 1:
                return False
            left = self._db.execute(
                "SELECT COUNT(*) FROM covers WHERE request_id=? AND state='pending'",
                (rid,)).fetchone()[0]
            if left == 0:
                self._db.execute(
                    "UPDATE cover_sets SET job_state='ready' WHERE request_id=?"
                    " AND job_state='making'", (rid,))
            return True

    def covers(self, rid: str) -> list[Cover]:
        with self._lock:
            rows = self._db.execute(
                f"SELECT {_COLS} FROM covers WHERE request_id=? ORDER BY idx", (rid,)).fetchall()
        return [Cover(*r) for r in rows]

    def get(self, rid: str, idx: int) -> Cover:
        with self._lock:
            row = self._db.execute(
                f"SELECT {_COLS} FROM covers WHERE request_id=? AND idx=?", (rid, idx)).fetchone()
        if row is None:
            raise NotFound(f"{rid}/{idx}")
        return Cover(*row)

    def list_in(self, states: set[str]) -> list[Cover]:
        if not states:
            return []
        with self._lock:
            rows = self._db.execute(
                f"SELECT {_COLS} FROM covers WHERE state IN (%s) ORDER BY invoiced_at, request_id,"
                " idx" % ",".join("?" * len(states)), tuple(states)).fetchall()
        return [Cover(*r) for r in rows]

    def set_invoice(self, rid: str, idx: int, k: bytes, payment_hash: str, blob_path,
                    invoice_address: str | None = None) -> None:
        """A ready option gets its key, hash and ciphertext and becomes invoiced."""
        if crypto.payment_hash(k) != payment_hash:
            raise ValueError("payment hash does not match the key")
        with self._lock:
            cur = self._db.execute(
                "UPDATE covers SET state='invoiced', k=?, payment_hash=?, blob_path=?,"
                " invoice_address=?, invoiced_at=?, settle_failures=0"
                " WHERE request_id=? AND idx=? AND state='ready'",
                (bytes(k), payment_hash, str(blob_path), invoice_address, time.time(), rid, idx))
        if cur.rowcount != 1:
            raise IllegalTransition(
                f"{rid}/{idx}: cannot invoice from {self.get(rid, idx).state!r}")

    def set_invoice_address(self, rid: str, idx: int, invoice_address: str) -> None:
        with self._lock:
            cur = self._db.execute(
                "UPDATE covers SET invoice_address=? WHERE request_id=? AND idx=?"
                " AND state='invoiced'", (invoice_address, rid, idx))
        if cur.rowcount != 1:
            raise IllegalTransition(
                f"{rid}/{idx}: no open invoice in {self.get(rid, idx).state!r}")

    def key(self, rid: str, idx: int) -> bytes:
        with self._lock:
            row = self._db.execute(
                "SELECT k FROM covers WHERE request_id=? AND idx=?", (rid, idx)).fetchone()
        if row is None:
            raise NotFound(f"{rid}/{idx}")
        if row[0] is None:
            raise KeyError(f"no key set for cover {rid}/{idx}")
        return bytes(row[0])

    def transition(self, rid: str, idx: int, to: str) -> Cover:
        """invoiced -> settled, or invoiced -> ready (expired or cancelled).

        Back to ready forgets the old key, hash, blob path and invoice, so the next invoice is
        made with a fresh key and a payment hash is never reused.
        """
        froms = [s for s, tos in _ALLOWED.items() if to in tos]
        if not froms:
            raise IllegalTransition(f"{rid}/{idx}: cannot move to {to!r}")
        clear = (", k=NULL, payment_hash=NULL, blob_path=NULL, invoice_address=NULL,"
                 " invoiced_at=NULL, settle_failures=0") if to == "ready" else ""
        with self._lock:
            cur = self._db.execute(
                f"UPDATE covers SET state=?{clear} WHERE request_id=? AND idx=? AND state IN (%s)"
                % ",".join("?" * len(froms)), (to, rid, idx, *froms))
        if cur.rowcount != 1:
            raise IllegalTransition(
                f"{rid}/{idx}: cannot move to {to!r} from {self.get(rid, idx).state!r}")
        return self.get(rid, idx)

    def bump_settle_failures(self, rid: str, idx: int) -> int:
        with self._lock:
            cur = self._db.execute(
                "UPDATE covers SET settle_failures = settle_failures + 1"
                " WHERE request_id=? AND idx=?", (rid, idx))
            if cur.rowcount != 1:
                raise NotFound(f"{rid}/{idx}")
            return self._db.execute(
                "SELECT settle_failures FROM covers WHERE request_id=? AND idx=?",
                (rid, idx)).fetchone()[0]
