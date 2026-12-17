"""Provider HTTP API and the pay-first hold-invoice payment loop.

Money rules this module enforces:
- A render starts only after the hold invoice reports `Received`.
- `settle(hash, K)` is called only after the ciphertext is on disk, attached to
  the request, and verified to decrypt with K.
- A failed render is answered with `cancel`, never with `settle`.
- K never leaves this process before settle: it is not logged, returned, or put
  in an error.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import FastAPI
from fastapi import Request as HttpRequest
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import crypto
from .broker_client import BrokerClient, BrokerError, JobNotFound, JobStatus
from .config import ProviderConfig
from .cover_store import CoverStore
from .covers import COVER_FILE_NAME, CoverRefused, CoverService
from .fiber_rpc import FiberRpc, FiberRpcError, says_no_such_invoice
from .limits import SlidingQuota, client_key
from .media import encode_full, make_preview
from .store import NoCredits, NotFound, NotSettled, Request, Store

log = logging.getLogger("mucelent.provider")

SONG_SECONDS = 90
INSTRUMENTAL_SECONDS = 60
# What a listener may ask for; the broker also holds the length under the model's own limit.
INSTRUMENTAL_SECONDS_MIN, INSTRUMENTAL_SECONDS_MAX = 30, 300
INVOICE_EXPIRY_S = 600
# An invoice the node cannot find this long after creation is given up on.
STALE_INVOICE_S = INVOICE_EXPIRY_S + 3600
# Past this age no payment can still be held on an invoice: it had to be paid before the
# invoice expired, and fnn fails a held payment back when its final-hop TLC runs out (24 h,
# measured on v0.11.0-rc2). Two hours of margin. An invoice the node still will not let go of
# is then given up, so it stops holding an open-invoice slot.
HELD_CEILING_S = INVOICE_EXPIRY_S + 24 * 3600 + 2 * 3600
LOOP_INTERVAL_S = 2.0
MAX_FINALIZE_ATTEMPTS = 3
# A paid render whose broker stays unreachable this long is given up on and the held payment
# released. Long enough to ride out a broker restart (systemd restarts it within ~5 s; the
# lost job is then resubmitted), far shorter than the hold invoice's TLC lifetime.
BROKER_LOSS_S = 60.0
DRAFT_POLL_S = 0.5
# Under Cloudflare's ~100 s origin timeout (HTTP 524), so the listener gets our 504 and the
# draft is handed back (not counted) instead of an edge error.
DRAFT_TIMEOUT_S = 90.0
DRAFT_STYLE_MAX = 200  # the broker's STYLE_MAX

OpenInvoice = str | tuple[str, int, str]  # song request id, or (request id, option, hash)

_FILE_NAME = re.compile(r"^[0-9a-f]{32}-\d{1,4}(-preview)?\.(ogg|muc)$")
_MEDIA_TYPES = {".ogg": "audio/ogg", ".muc": "application/octet-stream", ".jpg": "image/jpeg"}


def _reason(status: int, reason: str, **extra) -> JSONResponse:
    return JSONResponse({"reason": reason, **extra}, status_code=status)


def _redact(text: str, k: bytes) -> str:
    return re.sub(re.escape(k.hex()), "<redacted>", text, flags=re.IGNORECASE)


def _write_atomic(dest: Path, data: bytes, work_dir: Path) -> None:
    tmp = work_dir / (dest.name + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, dest)


def _read_lyrics_result(path: str) -> tuple[str, str]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    lyrics, style = data.get("lyrics"), data.get("style")
    if not isinstance(lyrics, str) or not isinstance(style, str):
        raise ValueError("lyrics result lacks string lyrics/style")
    return lyrics, style


# The broker job kind for a song, per song engine.
SONG_KINDS = {"yue2": "song", "ace": "song-ace"}
# Style + lyrics a song engine takes in one prompt (ACE Music's own limit; the broker refuses more).
# Checked before an invoice exists, so a listener never pays for a render that cannot start.
SONG_TEXT_LIMITS = {"ace": 4096}


def song_text_too_long(song_engine: str, style: str, lyrics: str) -> int | None:
    """The engine's limit when style + lyrics exceed it, else None."""
    limit = SONG_TEXT_LIMITS.get(song_engine)
    return limit if limit is not None and len(style) + len(lyrics) > limit else None


def _render_job(kind: str, lyrics: str, style: str, seconds: int | None = None,
                song_engine: str = "yue2") -> tuple[str, dict]:
    """`seconds`: the length the request asked for; it applies to an instrumental only.
    `song_engine`: the provider's song model (config `song_engine`); instrumentals ignore it."""
    if kind == "song":
        return SONG_KINDS[song_engine], {"style": style, "lyrics": lyrics, "seconds": SONG_SECONDS}
    return "instrumental", {"style": style, "seconds": seconds or INSTRUMENTAL_SECONDS}


class ProviderService:
    """Owns the payment loop and the in-memory job tables (rebuilt on restart)."""

    def __init__(self, cfg: ProviderConfig, rpc: FiberRpc, broker: BrokerClient, store: Store,
                 *, draft_poll_s: float = DRAFT_POLL_S):
        self.cfg, self.rpc, self.broker, self.store = cfg, rpc, broker, store
        self.draft_poll_s = draft_poll_s
        self.data_dir = Path(cfg.data_dir).resolve()
        self.work_dir = self.data_dir / ".work"  # never served: /files names have no "/"
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self._render_jobs: dict[str, str] = {}  # request id -> broker job (iteration 0)
        self._iter_jobs: dict[tuple[str, int], tuple[str, str]] = {}  # (id, n) -> (job, action)
        self._iter_failed: set[tuple[str, int]] = set()
        self._job_status: dict[str, JobStatus] = {}
        self._cancel_pending: set[str] = set()
        self._finalize_failures: dict[str, int] = {}
        self._broker_down_since: dict[str, float] = {}  # request id -> first failed broker call
        self._drafts = SlidingQuota(cfg.drafts_per_ip_per_hour)
        # client key -> invoices it opened: a song request id, or (request id, option, hash)
        self._open_by_client: dict[str, set[OpenInvoice]] = {}
        self._now = time.monotonic
        self._tick_lock = asyncio.Lock()
        self._pubkey: str | None = None
        self.covers = CoverService(cfg, broker, store, CoverStore(store.path), self.data_dir,
                                   self.work_dir, write_atomic=_write_atomic, url=self._url,
                                   rpc=rpc, redact=_redact, open_refusal=self.open_refusal,
                                   note_open=self.note_open_cover,
                                   invoice_expiry_s=INVOICE_EXPIRY_S,
                                   stale_invoice_s=STALE_INVOICE_S,
                                   held_ceiling_s=HELD_CEILING_S,
                                   broker_loss_s=BROKER_LOSS_S, lock=self._tick_lock)

    # ---- payment loop -------------------------------------------------------

    def requeue_on_startup(self) -> None:
        """A render in flight when the process died is lost: render it again.

        A later version in flight is lost too (its broker job lived only in memory): refund its
        credits and mark it failed, once.
        """
        for r in self.store.list_in({"rendering"}):
            self.store.transition(r.id, "paid_held")
            log.info("requeued %s after restart", r.id)
        for rid, n, kind in self.store.undelivered_iterations():
            left = self.store.fail_iteration(rid, n, kind)
            if left is not None:
                log.info("refunded %s for iteration %s/%d lost in a restart (credits %d)",
                         kind, rid, n, left)
        self.covers.requeue_on_startup()

    async def run(self) -> None:
        while True:
            try:
                await self.tick()
            except Exception:
                log.exception("payment loop tick failed")
            await asyncio.sleep(LOOP_INTERVAL_S)

    async def tick(self) -> None:
        async with self._tick_lock:
            handlers = (("invoiced", self._on_invoiced), ("paid_held", self._on_paid_held),
                        ("rendering", self._on_rendering), ("ready", self._on_ready))
            for state, handler in handlers:
                for r in self.store.list_in({state}):
                    try:
                        await handler(r)
                    except Exception:
                        log.exception("%s handler failed for %s", state, r.id)
            try:
                await self._poll_iterations()
            except Exception:
                log.exception("iteration pass failed")
            try:
                await self.covers.tick()
            except Exception:
                log.exception("cover pass failed")

    async def _on_invoiced(self, r: Request) -> None:
        if r.payment_hash is None:  # died before the key was set: no invoice can exist
            self.store.transition(r.id, "cancelled")
            return
        status, unknown = None, None
        try:
            status = await self.rpc.invoice_status(r.payment_hash)
        except FiberRpcError as e:
            unknown = e
        if unknown is not None:
            if time.time() - r.created_at <= STALE_INVOICE_S:
                log.warning("invoice_status failed for %s: %s", r.id, unknown)
            elif await self._node_let_go(r, unknown):
                log.warning("invoice for %s unknown long after creation; expiring", r.id)
                self.store.transition(r.id, "expired")
            elif time.time() - r.created_at > HELD_CEILING_S:
                log.error("invoice for %s still unreadable after %d h; no payment can be held "
                          "any more, expiring", r.id, HELD_CEILING_S // 3600)
                self.store.transition(r.id, "expired")
            return
        if status == "Received":
            # Amount is not re-checked: fnn refuses a payment below a hold invoice's amount.
            self.store.transition(r.id, "paid_held")
            log.info("payment held for %s", r.id)
        elif status == "Expired":
            self.store.transition(r.id, "expired")
        elif status == "Cancelled":
            self.store.transition(r.id, "cancelled")
        elif status == "Paid":
            log.error("invoice for %s is Paid but was never settled by us", r.id)

    async def _node_let_go(self, r: Request, status_error: FiberRpcError) -> bool:
        """A stale invoice whose status cannot be read may still hold a payment (the node may
        only be unreachable). Give the request up only once the node has provably let go of
        the hash: it says it has no such invoice, or the cancel succeeds. Otherwise keep the
        request and its key, and look again next tick."""
        if says_no_such_invoice(status_error):
            return True
        cancel_error = None
        try:
            await self.rpc.cancel(r.payment_hash)
        except FiberRpcError as e:
            cancel_error = e
        if cancel_error is None or says_no_such_invoice(cancel_error):
            return True
        log.warning("stale invoice for %s is still unreadable and cancel failed: %s; keeping it",
                    r.id, cancel_error)
        return False

    async def _broker_unreachable(self, r: Request, e: BrokerError) -> None:
        """Count a failed broker call; past BROKER_LOSS_S the render is cancelled (refund)."""
        since = self._broker_down_since.setdefault(r.id, time.monotonic())
        down = time.monotonic() - since
        if down < BROKER_LOSS_S:
            log.warning("broker unreachable for %s (%.0f s): %s", r.id, down, e)
            return
        log.warning("broker unreachable for %s for %.0f s; cancelling invoice", r.id, down)
        self._cancel_pending.add(r.id)
        await self._cancel(r)

    async def _on_paid_held(self, r: Request) -> None:
        if r.id in self._cancel_pending:
            await self._cancel(r)
            return
        kind, params = _render_job(r.kind, r.lyrics, r.style, r.seconds, self.cfg.song_engine)
        try:
            job = await self.broker.submit(kind, params)
        except BrokerError as e:  # retried next tick, until BROKER_LOSS_S
            await self._broker_unreachable(r, e)
            return
        self._broker_down_since.pop(r.id, None)
        self._render_jobs[r.id] = job
        self.store.transition(r.id, "rendering")

    async def _on_rendering(self, r: Request) -> None:
        if r.id in self._cancel_pending:
            await self._cancel(r)
            return
        job = self._render_jobs.get(r.id)
        if job is None:
            self.store.transition(r.id, "paid_held")
            return
        try:
            st = await self.broker.status(job)
        except JobNotFound:
            log.warning("broker lost job for %s; resubmitting", r.id)
            self._broker_down_since.pop(r.id, None)  # it answered: the outage is over
            self._render_jobs.pop(r.id, None)
            self.store.transition(r.id, "paid_held")
            return
        except BrokerError as e:
            await self._broker_unreachable(r, e)
            return
        self._broker_down_since.pop(r.id, None)
        self._job_status[r.id] = st
        if st.state == "failed":
            log.warning("render failed for %s; cancelling invoice", r.id)
            self._cancel_pending.add(r.id)
            await self._cancel(r)
        elif st.state == "done":
            await self._finalize(r, st.result_path)

    async def _finalize(self, r: Request, wav_path: str | None) -> None:
        try:
            if wav_path is None:
                raise ValueError("done job without result_path")
            await self._encrypt_and_attach(r.id, Path(wav_path))
        except Exception:
            n = self._finalize_failures.get(r.id, 0) + 1
            self._finalize_failures[r.id] = n
            log.exception("finalize failed for %s (attempt %d)", r.id, n)
            if n >= MAX_FINALIZE_ATTEMPTS:
                self._cancel_pending.add(r.id)
                await self._cancel(r)
            return
        self.store.transition(r.id, "ready")
        self._finalize_failures.pop(r.id, None)

    async def _encrypt_and_attach(self, rid: str, wav: Path) -> None:
        preview = self.data_dir / f"{rid}-0-preview.ogg"
        blob_path = self.data_dir / f"{rid}-0.muc"
        plain = self.work_dir / f"{rid}-0.ogg"
        try:
            await asyncio.to_thread(make_preview, wav, preview)
            await asyncio.to_thread(encode_full, wav, plain)
            blob = crypto.encrypt_song(self.store.key(rid), plain.read_bytes())
        finally:
            plain.unlink(missing_ok=True)  # the clear full song never outlives this call
        _write_atomic(blob_path, blob, self.work_dir)
        self.store.attach_artifact(rid, 0, preview, blob_path=blob_path)

    def _blob_ok(self, rid: str, k: bytes) -> bool:
        art = next((a for a in self.store.artifacts(rid) if a.iteration == 0), None)
        if art is None or art.blob_path is None:
            return False
        try:
            crypto.decrypt_song(k, Path(art.blob_path).read_bytes())
        except (OSError, crypto.BadBlob):
            return False
        return True

    async def _on_ready(self, r: Request) -> None:
        k = self.store.key(r.id)
        if not self._blob_ok(r.id, k):
            log.error("%s is ready but its ciphertext is missing or invalid; not settling", r.id)
            return
        # The node's error text can echo K. Only the redacted message leaves the except block,
        # so a later failure cannot carry the raw error into a traceback as its context.
        settle_error = None
        try:
            await self.rpc.settle(r.payment_hash, k)
        except FiberRpcError as e:
            settle_error = _redact(str(e), k)
        if settle_error is not None:
            log.warning("settle failed for %s: %s", r.id, settle_error)
            status = await self._invoice_status_or_none(r)
            if status in ("Expired", "Cancelled"):
                # The node dropped the hold (e.g. TLC timeout): the payer is refunded, and
                # settling is no longer possible. Stop retrying.
                self.store.transition(r.id, "expired")
                self._render_jobs.pop(r.id, None)
                self._job_status.pop(r.id, None)
                log.error("held payment for %s was %s on the node before settle", r.id, status)
                return
            if status != "Paid":  # Paid: a crash after an earlier, successful settle
                return
        self.store.transition(r.id, "settled")
        self._render_jobs.pop(r.id, None)
        self._job_status.pop(r.id, None)
        log.info("settled %s", r.id)

    async def _cancel(self, r: Request) -> None:
        try:
            await self.rpc.cancel(r.payment_hash)
        except FiberRpcError as e:
            if await self._invoice_status_or_none(r) != "Cancelled":
                log.warning("cancel failed for %s: %s; will retry", r.id, e)
                return
        self.store.transition(r.id, "cancelled")
        self._cancel_pending.discard(r.id)
        self._render_jobs.pop(r.id, None)
        self._job_status.pop(r.id, None)
        self._finalize_failures.pop(r.id, None)
        self._broker_down_since.pop(r.id, None)
        log.info("cancelled %s; held payment released", r.id)

    async def _invoice_status_or_none(self, r: Request) -> str | None:
        try:
            return await self.rpc.invoice_status(r.payment_hash)
        except FiberRpcError:
            return None

    async def _poll_iterations(self) -> None:
        for key, (job, action) in list(self._iter_jobs.items()):
            try:
                st = await self.broker.status(job)
            except JobNotFound:
                log.warning("broker lost iteration %s/%d", *key)
                self._fail_iteration(key, action)
                self._drop_iteration(key)
                continue
            except BrokerError as e:
                # Transient (restart, 5xx, timeout): the GPU job may still be running.
                log.warning("broker status failed for iteration %s/%d: %s; will retry", *key, e)
                continue
            self._job_status[key[0]] = st
            if st.state in ("queued", "running"):
                continue
            if st.state == "failed":
                log.warning("iteration %s/%d failed", *key)
                self._fail_iteration(key, action)
            else:
                try:
                    await self._deliver_iteration(key, action, st.result_path)
                except Exception:
                    log.exception("iteration %s/%d could not be delivered", *key)
                    self._fail_iteration(key, action)
            self._drop_iteration(key)

    def _drop_iteration(self, key: tuple[str, int]) -> None:
        self._iter_jobs.pop(key, None)
        self._job_status.pop(key[0], None)

    def _fail_iteration(self, key: tuple[str, int], action: str) -> None:
        # Called at most once per key: the caller drops the job from _iter_jobs right after.
        self._iter_failed.add(key)
        try:
            left = self.store.fail_iteration(key[0], key[1], action)
            log.info("refunded %s for failed iteration %s/%d (credits %s)", action, *key, left)
        except Exception:
            log.exception("refund failed for iteration %s/%d", *key)

    async def _deliver_iteration(self, key: tuple[str, int], action: str, result: str) -> None:
        rid, n = key
        if action == "lyrics":
            lyrics, style = _read_lyrics_result(result)
            self.store.record_iteration(rid, n, "lyrics", lyrics, style)
            return
        preview = self.data_dir / f"{rid}-{n}-preview.ogg"
        plain = self.data_dir / f"{rid}-{n}.ogg"  # after settle: plain Opus, no encryption
        await asyncio.to_thread(make_preview, Path(result), preview)
        await asyncio.to_thread(encode_full, Path(result), plain)
        self.store.attach_artifact(rid, n, preview, plain_path=plain)

    # ---- views ---------------------------------------------------------------

    def _url(self, path: str | None) -> str | None:
        if path is None:
            return None
        return f"{self.cfg.public_url.rstrip('/')}/files/{Path(path).name}"

    def request_view(self, r: Request) -> dict:
        its = []
        for it in self.store.iterations(r.id):
            key = (r.id, it.n)
            if it.n == 0:
                pending = r.state in ("invoiced", "paid_held", "rendering", "ready")
                failed = r.state in ("cancelled", "expired")
            else:
                pending = key in self._iter_jobs
                failed = it.failed or key in self._iter_failed
            its.append({"n": it.n, "kind": it.kind, "lyrics": it.lyrics, "style": it.style,
                        "preview_url": self._url(it.preview_path),
                        "blob_url": self._url(it.blob_path),
                        "audio_url": self._url(it.plain_path),
                        "pending": pending, "failed": failed})
        st = self._job_status.get(r.id)
        active = st is not None and st.state in ("queued", "running")
        return {"state": r.state, "credits_left": r.credits_left,
                "queue_position": st.queue_position if active else None,
                "eta_s": st.eta_s if active else None, "iterations": its,
                "covers": self.covers.view(r.id)}

    def latest_text(self, rid: str) -> tuple[str, str]:
        for it in reversed(self.store.iterations(rid)):
            key = (rid, it.n)
            if it.kind == "lyrics" and (key in self._iter_jobs or key in self._iter_failed or it.failed
                                        or (it.lyrics, it.style) == ("", "")):
                continue
            return it.lyrics, it.style
        r = self.store.get(rid)
        return r.lyrics, r.style

    def file_path(self, name: str) -> Path | None:
        if not (_FILE_NAME.match(name) or COVER_FILE_NAME.fullmatch(name)):
            return None
        path = (self.data_dir / name).resolve()
        if path.parent != self.data_dir or not path.is_file():
            return None
        return path

    async def pubkey(self) -> str | None:
        if self._pubkey is None:
            try:
                self._pubkey = (await self.rpc.node_info()).get("pubkey")
            except FiberRpcError as e:
                log.warning("node_info failed: %s", e)
        return self._pubkey

    def track_iteration(self, rid: str, n: int, job: str, action: str) -> None:
        self._iter_jobs[(rid, n)] = (job, action)

    def take_draft(self, client: str) -> bool:
        return self._drafts.take(client, self._now())

    def give_back_draft(self, client: str) -> None:
        """A draft that produced nothing (timed out, failed) does not count against the client."""
        self._drafts.give_back(client)

    def open_invoices_of(self, client: str) -> int:
        """Unpaid invoices this client holds open, songs and covers (in memory: a restart
        forgets them)."""
        still = {e for e in self._open_by_client.get(client, set()) if self._still_open(e)}
        if still:
            self._open_by_client[client] = still
        else:
            self._open_by_client.pop(client, None)
        return len(still)

    def _still_open(self, entry: OpenInvoice) -> bool:
        if isinstance(entry, tuple):
            return self.covers.is_open(*entry)
        try:
            return self.store.get(entry).state == "invoiced"
        except NotFound:
            return False

    def note_open_invoice(self, client: str, rid: str) -> None:
        self._open_by_client.setdefault(client, set()).add(rid)

    def note_open_cover(self, client: str, rid: str, idx: int, payment_hash: str) -> None:
        self._open_by_client.setdefault(client, set()).add((rid, idx, payment_hash))

    def open_refusal(self, client: str) -> str | None:
        """Why a new invoice (song or cover) may not be opened for this client, or None.
        Callers make the invoice row with no await after this check."""
        if self.open_invoices_of(client) >= self.cfg.max_open_invoices_per_ip:
            return "open_limit"
        open_now = len(self.store.list_in({"invoiced"})) + self.covers.open_count()
        if open_now >= self.cfg.max_open_invoices:
            return "too_many_open"
        return None


# ---- HTTP ----------------------------------------------------------------------

def rewrite_style(style: str | None) -> str | None:
    """The style to keep through a lyrics rewrite, or None if the broker would refuse it (a
    request's style may be longer or looser than a draft's): the model then writes one."""
    if not isinstance(style, str):
        return None
    style = style.strip()
    if not 1 <= len(style) <= DRAFT_STYLE_MAX or not style.isprintable():
        return None
    return style


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class _LengthBody(_Body):
    """A body that may carry an instrumental's length in whole seconds."""
    kind: Literal["song", "instrumental"]
    seconds: int | None = Field(default=None, strict=True,
                                ge=INSTRUMENTAL_SECONDS_MIN, le=INSTRUMENTAL_SECONDS_MAX)

    @model_validator(mode="after")
    def _only_an_instrumental_has_a_length(self):
        if self.seconds is not None and self.kind != "instrumental":
            raise ValueError("seconds applies to an instrumental only")
        return self


class DraftBody(_LengthBody):
    idea: str = Field(min_length=1, max_length=2000)
    # Accepted for older web builds; grants nothing. Drafts are limited per client address.
    session: str | None = Field(default=None, max_length=128)
    # A style preset the listener chose: the model then writes only the lyrics (or a few extra tags).
    style: str | None = Field(default=None, max_length=DRAFT_STYLE_MAX)

    @field_validator("style")
    @classmethod
    def _one_printable_line(cls, v: str | None) -> str | None:
        if v is not None and (not v.strip() or not v.isprintable()):
            raise ValueError("style must be one non-empty line of printable characters")
        return v


class RequestBody(_LengthBody):
    idea: str = Field(min_length=1, max_length=2000)
    lyrics: str = Field(default="", max_length=10_000)
    style: str = Field(min_length=1, max_length=500)


class IterationBody(_Body):
    action: Literal["song", "instrumental", "lyrics"]
    lyrics: str | None = Field(default=None, max_length=10_000)
    style: str | None = Field(default=None, max_length=500)
    instruction: str | None = Field(default=None, max_length=1000)


def create_app(cfg: ProviderConfig, rpc: FiberRpc, broker: BrokerClient, store: Store,
               *, run_loop: bool = True, draft_poll_s: float = DRAFT_POLL_S) -> FastAPI:
    svc = ProviderService(cfg, rpc, broker, store, draft_poll_s=draft_poll_s)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        svc.requeue_on_startup()
        task = asyncio.create_task(svc.run()) if run_loop else None
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    app = FastAPI(title="Mucelent provider", lifespan=lifespan)
    app.state.service = svc
    app.add_middleware(CORSMiddleware, allow_origins=[cfg.site_origin, *cfg.extra_origins],
                       allow_methods=["GET", "POST"], allow_headers=["content-type"])

    @app.get("/info")
    async def info():
        try:
            eta = await broker.queue_eta_s()
        except BrokerError:
            eta = None
        return {"id": cfg.id, "name": cfg.name, "price_shannons": cfg.price_shannons,
                "allowance": cfg.allowance, "costs": cfg.costs, "kinds": cfg.kinds,
                "fnn_pubkey": await svc.pubkey(), "fnn_ws_addr": cfg.fnn_ws_addr,
                "fnn_p2p_addr": cfg.fnn_p2p_addr, "queue_eta_s": eta,
                "public_url": cfg.public_url,  # what register-provider.ts registers
                "cover_price_shannons": cfg.cover_price_shannons,
                "song_engine": cfg.song_engine}

    def _client(request: HttpRequest) -> str:
        peer = request.client.host if request.client else None
        return client_key(peer, request.headers.get("cf-connecting-ip"))

    @app.post("/drafts")
    async def drafts(body: DraftBody, request: HttpRequest):
        if body.kind not in cfg.kinds:
            return _reason(400, "unsupported_kind")
        try:
            eta, queued_lyrics = await broker.queue_load()
        except BrokerError as e:
            log.warning("draft refused, broker unreachable: %s", e)
            return _reason(502, "broker_unavailable")
        if queued_lyrics > cfg.max_queued_lyrics or eta > cfg.max_queue_eta_s / 2:
            return _reason(503, "busy")  # paid renders come first; nothing counted
        client = _client(request)
        if not svc.take_draft(client):
            return _reason(429, "draft_limit")
        try:
            params = {"idea": body.idea, "kind": body.kind}
            if body.kind == "song":
                params["seconds"] = SONG_SECONDS
            elif body.seconds is not None:
                params["seconds"] = body.seconds  # the arrangement is written to fit the length
            if body.style is not None:
                params["style"] = body.style.strip()
            job = await broker.submit("lyrics", params)
            deadline = time.monotonic() + DRAFT_TIMEOUT_S
            while True:
                st = await broker.status(job)
                if st.state == "done":
                    lyrics, style = _read_lyrics_result(st.result_path)
                    return {"lyrics": lyrics, "style": style}
                if st.state == "failed":
                    svc.give_back_draft(client)
                    return _reason(502, "draft_failed")
                if time.monotonic() >= deadline:
                    svc.give_back_draft(client)
                    return _reason(504, "draft_timeout")
                await asyncio.sleep(svc.draft_poll_s)
        except (BrokerError, OSError, ValueError) as e:
            log.warning("draft failed: %s", e)
            svc.give_back_draft(client)
            return _reason(502, "broker_unavailable")

    @app.post("/requests")
    async def create_request(body: RequestBody, request: HttpRequest):
        if body.kind not in cfg.kinds:
            return _reason(400, "unsupported_kind")
        if body.kind == "song" and (limit := song_text_too_long(cfg.song_engine, body.style, body.lyrics)):
            return _reason(400, "text_too_long", max_chars=limit)
        try:
            eta = await broker.queue_eta_s()
        except BrokerError:
            return _reason(503, "broker_unavailable")
        if eta > cfg.max_queue_eta_s:
            return _reason(503, "queue_full", queue_eta_s=eta)
        # Checked with no await before create, so concurrent posts cannot overshoot the cap.
        client = _client(request)
        refusal = svc.open_refusal(client)
        if refusal is not None:
            return _reason(429, refusal)
        r = store.create(body.idea, body.kind, body.lyrics, body.style, body.seconds)
        svc.note_open_invoice(client, r.id)
        store.record_iteration(r.id, 0, body.kind, body.lyrics, body.style)
        k = crypto.new_key()
        store.set_key(r.id, k)  # exactly once, before invoicing
        ph = crypto.payment_hash(k)
        del k
        try:
            addr = await rpc.new_hold_invoice(cfg.price_shannons, ph,
                                              f"Mucelent: {body.idea[:60]}", INVOICE_EXPIRY_S)
        except FiberRpcError as e:
            log.warning("new_hold_invoice failed for %s: %s", r.id, e)
            store.transition(r.id, "cancelled")
            with contextlib.suppress(FiberRpcError):  # in case it was created after all
                await rpc.cancel(ph)
            return _reason(502, "fiber_unavailable")
        return {"id": r.id, "invoice_address": addr, "payment_hash": ph,
                "amount_shannons": cfg.price_shannons}

    @app.get("/requests/{rid}")
    async def get_request(rid: str):
        try:
            return svc.request_view(store.get(rid))
        except NotFound:
            return _reason(404, "not_found")

    @app.post("/requests/{rid}/iterations")
    async def iterate(rid: str, body: IterationBody):
        try:
            r = store.get(rid)
        except NotFound:
            return _reason(404, "not_found")
        if r.state != "settled":
            return _reason(409, "not_settled", state=r.state)
        if body.action != "lyrics" and body.action not in cfg.kinds:
            return _reason(400, "unsupported_kind")
        if r.credits_left < cfg.costs[body.action]:
            return _reason(402, "no_credits")
        base_lyrics, base_style = svc.latest_text(rid)
        lyrics = base_lyrics if body.lyrics is None else body.lyrics
        style = base_style if body.style is None else body.style
        if body.action == "lyrics":
            kind, params = "lyrics", {"idea": r.idea, "kind": r.kind, "previous_lyrics": lyrics}
            if r.kind == "song":
                params["seconds"] = SONG_SECONDS
            if body.instruction:
                params["instruction"] = body.instruction
            kept = rewrite_style(style)
            if kept is not None:
                params["style"] = kept  # a rewrite changes the words, not the listener's style
        else:
            if body.action == "song" and (limit := song_text_too_long(cfg.song_engine, style, lyrics)):
                return _reason(400, "text_too_long", max_chars=limit)
            kind, params = _render_job(body.action, lyrics, style, r.seconds, cfg.song_engine)
        try:
            job = await broker.submit(kind, params)
        except BrokerError as e:
            log.warning("iteration submit failed for %s: %s", rid, e)
            return _reason(502, "broker_unavailable")
        # No await from here on: spend, numbering and recording are atomic on the loop.
        try:
            left = store.spend(rid, body.action)
        except NotSettled:
            return _reason(409, "not_settled")
        except NoCredits:
            return _reason(402, "no_credits")
        n = max(it.n for it in store.iterations(rid)) + 1
        if body.action == "lyrics":
            store.record_iteration(rid, n, "lyrics", "", "")  # filled in when the job is done
        else:
            store.record_iteration(rid, n, body.action, lyrics, style)
        svc.track_iteration(rid, n, job, body.action)
        return {"n": n, "credits_left": left}

    @app.post("/requests/{rid}/covers")
    async def start_covers(rid: str, request: HttpRequest):
        try:
            return await svc.covers.start(rid, _client(request))
        except CoverRefused as e:
            return _reason(e.status, e.reason)

    @app.post("/requests/{rid}/covers/{idx}/invoice")
    async def cover_invoice(rid: str, idx: str, request: HttpRequest):
        try:
            return await svc.covers.invoice(rid, idx, _client(request))
        except CoverRefused as e:
            return _reason(e.status, e.reason)

    @app.get("/files/{name}")
    async def files(name: str):
        path = svc.file_path(name)
        if path is None:
            return _reason(404, "not_found")
        # Cover names are reused (a blob across invoices, a preview across a retry set).
        headers = {"Cache-Control": "no-store"} if COVER_FILE_NAME.fullmatch(name) else None
        return FileResponse(path, media_type=_MEDIA_TYPES[path.suffix], headers=headers)

    return app


def main() -> None:
    import uvicorn

    ap = argparse.ArgumentParser(description="Mucelent provider service")
    ap.add_argument("config")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8400)
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO)
    cfg = ProviderConfig.load(args.config)
    data = Path(cfg.data_dir)
    data.mkdir(parents=True, exist_ok=True)
    store = Store(data / "provider.db", allowance=cfg.allowance, costs=cfg.costs)
    rpc = FiberRpc(cfg.fnn_rpc_url, os.environ.get("MUCELENT_FNN_TOKEN"))
    app = create_app(cfg, rpc, BrokerClient(cfg.broker_url), store)
    # proxy_headers off: the client address is read by limits.client_key, which trusts only
    # CF-Connecting-IP from a loopback peer. uvicorn's X-Forwarded-For rewrite must not run first.
    uvicorn.run(app, host=args.host, port=args.port, proxy_headers=False)


if __name__ == "__main__":
    main()
