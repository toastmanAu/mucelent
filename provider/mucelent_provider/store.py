"""Per-request state machine, credits and artifacts, on sqlite3.

The song key K is secret until settle: it lives in its own column, is never
part of Request, and never appears in any repr or error message.
"""
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from . import crypto
from .config import DEFAULT_ALLOWANCE, DEFAULT_COSTS

State = Literal["invoiced", "paid_held", "rendering", "ready", "settled", "cancelled", "expired"]

_ALLOWED: dict[str, tuple[str, ...]] = {
    "invoiced": ("paid_held", "expired", "cancelled"),
    "paid_held": ("rendering", "cancelled"),
    "rendering": ("ready", "cancelled", "paid_held"),
    "ready": ("settled", "expired"),  # expired: the node dropped the hold before settle
}


class IllegalTransition(Exception):
    pass


class NotSettled(IllegalTransition):
    """Credits can only be spent once the request is settled."""


class NoCredits(Exception):
    pass


class NotFound(KeyError):
    pass


@dataclass(frozen=True)
class Request:
    id: str
    idea: str
    kind: str
    lyrics: str
    style: str
    state: str
    payment_hash: str | None
    credits_left: int
    created_at: float
    updated_at: float
    seconds: int | None = None  # the length an instrumental was asked for (None: the default)


@dataclass(frozen=True)
class Artifact:
    iteration: int
    preview_path: str
    blob_path: str | None
    plain_path: str | None


@dataclass(frozen=True)
class Iteration:
    """Iteration metadata joined with its artifact paths (None until rendered)."""
    n: int
    kind: str
    lyrics: str
    style: str
    preview_path: str | None
    blob_path: str | None
    plain_path: str | None
    failed: bool = False  # a later version that failed (its credits were refunded)


_SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, idea TEXT NOT NULL, kind TEXT NOT NULL,
  lyrics TEXT NOT NULL, style TEXT NOT NULL, state TEXT NOT NULL,
  payment_hash TEXT, k BLOB, credits_left INTEGER NOT NULL,
  created_at REAL NOT NULL, updated_at REAL NOT NULL, seconds INTEGER);
CREATE TABLE IF NOT EXISTS artifacts (
  request_id TEXT NOT NULL REFERENCES requests(id), iteration INTEGER NOT NULL,
  preview_path TEXT NOT NULL, blob_path TEXT, plain_path TEXT,
  PRIMARY KEY (request_id, iteration));
CREATE TABLE IF NOT EXISTS iterations (
  request_id TEXT NOT NULL REFERENCES requests(id), n INTEGER NOT NULL,
  kind TEXT NOT NULL, lyrics TEXT NOT NULL, style TEXT NOT NULL,
  PRIMARY KEY (request_id, n));
"""
_COLS = "id, idea, kind, lyrics, style, state, payment_hash, credits_left, created_at, updated_at, seconds"


class Store:
    def __init__(self, path, *, allowance: int = DEFAULT_ALLOWANCE, costs: dict[str, int] | None = None):
        self._allowance = allowance
        self._costs = dict(DEFAULT_COSTS if costs is None else costs)
        self.path = Path(path)  # the cover store opens its own connection on the same file
        self._lock = threading.Lock()
        self._db = sqlite3.connect(str(Path(path)), check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.executescript(_SCHEMA)
        cols = {r[1] for r in self._db.execute("PRAGMA table_info(iterations)")}
        if "failed" not in cols:  # databases from before M-12
            self._db.execute("ALTER TABLE iterations ADD COLUMN failed INTEGER NOT NULL DEFAULT 0")

        cols = {r[1] for r in self._db.execute("PRAGMA table_info(requests)")}
        if "seconds" not in cols:  # databases from before instrumentals had a length
            self._db.execute("ALTER TABLE requests ADD COLUMN seconds INTEGER")

    def __repr__(self) -> str:
        return "Store()"

    def close(self) -> None:
        self._db.close()

    def create(self, idea: str, kind: str, lyrics: str, style: str, seconds: int | None = None) -> Request:
        rid, now = uuid.uuid4().hex, time.time()
        with self._lock:
            self._db.execute(
                "INSERT INTO requests (id, idea, kind, lyrics, style, state, credits_left,"
                " created_at, updated_at, seconds) VALUES (?,?,?,?,?,'invoiced',?,?,?,?)",
                (rid, idea, kind, lyrics, style, self._allowance, now, now, seconds),
            )
        return self.get(rid)

    def get(self, id: str) -> Request:
        with self._lock:
            row = self._db.execute(f"SELECT {_COLS} FROM requests WHERE id=?", (id,)).fetchone()
        if row is None:
            raise NotFound(id)
        return Request(*row)

    def transition(self, id: str, to: str) -> Request:
        froms = [s for s, tos in _ALLOWED.items() if to in tos]
        with self._lock:
            cur = self._db.execute(
                "UPDATE requests SET state=?, updated_at=? WHERE id=? AND state IN (%s)"
                % ",".join("?" * len(froms)),
                (to, time.time(), id, *froms),
            )
            changed = cur.rowcount
        if changed == 0:
            self.get(id)  # NotFound if missing
            raise IllegalTransition(f"{id}: cannot move to {to!r} from {self.get(id).state!r}")
        return self.get(id)

    def set_key(self, id: str, k: bytes) -> None:
        with self._lock:
            cur = self._db.execute(
                "UPDATE requests SET k=?, payment_hash=?, updated_at=? WHERE id=?",
                (bytes(k), crypto.payment_hash(k), time.time(), id),
            )
        if cur.rowcount == 0:
            raise NotFound(id)

    def key(self, id: str) -> bytes:
        with self._lock:
            row = self._db.execute("SELECT k FROM requests WHERE id=?", (id,)).fetchone()
        if row is None:
            raise NotFound(id)
        if row[0] is None:
            raise KeyError(f"no key set for request {id}")
        return bytes(row[0])

    def attach_artifact(self, id: str, iteration: int, preview_path, blob_path=None, plain_path=None) -> None:
        with self._lock:
            self._db.execute(
                "INSERT OR REPLACE INTO artifacts VALUES (?,?,?,?,?)",
                (id, iteration, str(preview_path),
                 None if blob_path is None else str(blob_path),
                 None if plain_path is None else str(plain_path)),
            )

    def artifacts(self, id: str) -> list[Artifact]:
        with self._lock:
            rows = self._db.execute(
                "SELECT iteration, preview_path, blob_path, plain_path FROM artifacts"
                " WHERE request_id=? ORDER BY iteration", (id,)).fetchall()
        return [Artifact(*r) for r in rows]

    def record_iteration(self, id: str, n: int, kind: str, lyrics: str, style: str) -> None:
        """Insert or replace iteration n's metadata. Iteration 0 is the paid first render."""
        self.get(id)  # NotFound if missing
        with self._lock:
            self._db.execute(
                "INSERT OR REPLACE INTO iterations (request_id, n, kind, lyrics, style, failed)"
                " VALUES (?,?,?,?,?,0)",
                (id, n, kind, lyrics, style))

    def iterations(self, id: str) -> list[Iteration]:
        self.get(id)  # NotFound if missing
        with self._lock:
            rows = self._db.execute(
                "SELECT i.n, i.kind, i.lyrics, i.style, a.preview_path, a.blob_path, a.plain_path,"
                " i.failed FROM iterations i LEFT JOIN artifacts a"
                " ON a.request_id = i.request_id AND a.iteration = i.n"
                " WHERE i.request_id=? ORDER BY i.n", (id,)).fetchall()
        return [Iteration(*r[:7], failed=bool(r[7])) for r in rows]

    def fail_iteration(self, id: str, n: int, action: str) -> int | None:
        """Mark later version n failed and refund its cost, at most once.

        Returns the credits left after the refund, or None if n was already failed (or is
        not a later version), so a repeat never refunds twice.
        """
        if action not in self._costs:
            raise ValueError(f"unknown action {action!r}")
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                cur = self._db.execute(
                    "UPDATE iterations SET failed=1 WHERE request_id=? AND n=? AND n>0 AND failed=0",
                    (id, n))
                if cur.rowcount != 1:
                    self._db.execute("COMMIT")
                    return None
                self._db.execute(
                    "UPDATE requests SET credits_left = MIN(credits_left + ?, ?), updated_at=?"
                    " WHERE id=? AND state='settled'",
                    (self._costs[action], self._allowance, time.time(), id))
                left = self._db.execute(
                    "SELECT credits_left FROM requests WHERE id=?", (id,)).fetchone()[0]
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
        return left

    def undelivered_iterations(self) -> list[tuple[str, int, str]]:
        """(request id, n, kind) of later versions neither delivered nor failed.

        A render is delivered once it has an artifact; a lyrics rewrite once its text is filled
        in (it is recorded empty until the job is done).
        """
        with self._lock:
            rows = self._db.execute(
                "SELECT i.request_id, i.n, i.kind FROM iterations i"
                " JOIN requests r ON r.id = i.request_id"
                " LEFT JOIN artifacts a ON a.request_id = i.request_id AND a.iteration = i.n"
                " WHERE i.n > 0 AND i.failed = 0 AND r.state = 'settled' AND ("
                "   (i.kind = 'lyrics' AND i.lyrics = '' AND i.style = '')"
                "   OR (i.kind != 'lyrics' AND a.iteration IS NULL))"
                " ORDER BY r.created_at, i.n").fetchall()
        return [tuple(r) for r in rows]

    def spend(self, id: str, action: str) -> int:
        if action not in self._costs:
            raise ValueError(f"unknown action {action!r}")
        cost = self._costs[action]
        with self._lock:
            cur = self._db.execute(
                "UPDATE requests SET credits_left = credits_left - ?, updated_at=?"
                " WHERE id=? AND state='settled' AND credits_left >= ?",
                (cost, time.time(), id, cost),
            )
            if cur.rowcount == 1:
                return self._db.execute(
                    "SELECT credits_left FROM requests WHERE id=?", (id,)).fetchone()[0]
        state = self.get(id).state
        if state != "settled":
            raise NotSettled(f"{id}: cannot spend in state {state!r}")
        raise NoCredits(f"{id}: not enough credits for {action!r}")

    def refund(self, id: str, action: str) -> int:
        """Give back an action's cost (failed job). Never exceeds the allowance."""
        if action not in self._costs:
            raise ValueError(f"unknown action {action!r}")
        with self._lock:
            cur = self._db.execute(
                "UPDATE requests SET credits_left = MIN(credits_left + ?, ?), updated_at=?"
                " WHERE id=? AND state='settled'",
                (self._costs[action], self._allowance, time.time(), id),
            )
            if cur.rowcount == 1:
                return self._db.execute(
                    "SELECT credits_left FROM requests WHERE id=?", (id,)).fetchone()[0]
        state = self.get(id).state
        raise NotSettled(f"{id}: cannot refund in state {state!r}")

    def list_in(self, states: set[str]) -> list[Request]:
        if not states:
            return []
        with self._lock:
            rows = self._db.execute(
                f"SELECT {_COLS} FROM requests WHERE state IN (%s) ORDER BY created_at"
                % ",".join("?" * len(states)), tuple(states)).fetchall()
        return [Request(*r) for r in rows]
