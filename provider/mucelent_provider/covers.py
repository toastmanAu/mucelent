"""Cover art for an unlocked request: render a set of four, keep the full-size images private,
publish small watermarked previews.

A set is started, rendered by the broker's `cover` job, and reported in the request view. Paying
for one option: the full-size image is encrypted under a fresh key K, a hold invoice is made for
sha256(K), and K is revealed by settling once the payment is held and the blob is shown to open
with K. K never leaves this process before that settle.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
from collections.abc import Callable
from pathlib import Path

from PIL import Image

from . import crypto
from .broker_client import BrokerClient, BrokerError, JobNotFound
from .config import ProviderConfig
from .cover_store import COVER_COUNT, Cover, CoverStore
from .fiber_rpc import FiberRpc, FiberRpcError
from .limits import SlidingQuota
from .media import make_image_preview
from .store import NotFound, Request, Store

log = logging.getLogger("mucelent.provider.covers")

COVER_SIZE = (1024, 1024)
PROMPT_MAX = 600  # the broker refuses a longer prompt
PROMPT_END = "no text, no lettering"
_STYLE_SHARE = 150  # the style gets at least this much of the room when both are long
_PROMPT = ("Square album cover art for {what}. Theme: {idea}. Musical style: {style}. "
           "Evocative, painterly, striking composition, " + PROMPT_END)

# Served names: {rid}-c{i}-preview.jpg and {rid}-c{i}.muc, rid 32 lowercase hex, i 0-3.
# The plain full-size image ({rid}-c{i}.png) lives in the work directory and never matches.
COVER_FILE_NAME = re.compile(r"[0-9a-f]{32}-c[0-3](?:-preview\.jpg|\.muc)")
_INDEX = re.compile(r"[0-3]")
MAX_SETTLE_FAILURES = 3
INVOICE_DESCRIPTION = "Mucelent: cover art"


class CoverRefused(Exception):
    """A start refused with an HTTP status and a reason code."""

    def __init__(self, status: int, reason: str):
        super().__init__(reason)
        self.status, self.reason = status, reason


def preview_name(rid: str, idx: int) -> str:
    return f"{rid}-c{idx}-preview.jpg"


def blob_name(rid: str, idx: int) -> str:
    return f"{rid}-c{idx}.muc"


def _one_line(text: str) -> str:
    return " ".join(text.split())


def cover_prompt(r: Request) -> str:
    """The fixed template around the listener's idea and style, at most PROMPT_MAX characters,
    always ending with PROMPT_END. Idea and style only ever go into this string."""
    what = "a song" if r.kind == "song" else "an instrumental"
    idea, style = _one_line(r.idea), _one_line(r.style)
    room = PROMPT_MAX - len(_PROMPT.format(what=what, idea="", style=""))
    style = style[:max(_STYLE_SHARE, room - len(idea))].rstrip()
    idea = idea[:room - len(style)].rstrip()
    prompt = _PROMPT.format(what=what, idea=idea, style=style)
    assert len(prompt) <= PROMPT_MAX and prompt.endswith(PROMPT_END)
    return prompt


class CoverService:
    def __init__(self, cfg: ProviderConfig, broker: BrokerClient, requests: Store,
                 store: CoverStore, data_dir: Path, work_dir: Path, *,
                 write_atomic: Callable[[Path, bytes, Path], None],
                 url: Callable[[str | None], str | None],
                 rpc: FiberRpc, redact: Callable[[str, bytes], str],
                 open_refusal: Callable[[str], str | None],
                 note_open: Callable[[str, str, int, str], None],
                 invoice_expiry_s: int, stale_invoice_s: float):
        self.cfg, self.broker, self.requests, self.store = cfg, broker, requests, store
        self.data_dir, self.work_dir = data_dir, work_dir
        self._write_atomic, self._url = write_atomic, url
        self.rpc, self._redact = rpc, redact
        # The service's open-invoice caps, shared with song requests: a reason to refuse, or None.
        self._open_refusal, self._note_open = open_refusal, note_open
        self.invoice_expiry_s, self.stale_invoice_s = invoice_expiry_s, stale_invoice_s
        self._wall = time.time  # same clock as the store's invoiced_at
        self._jobs: dict[str, str] = {}  # request id -> broker job of the set being made
        self._starting: set[str] = set()  # set started, broker job not yet submitted
        self._quota = SlidingQuota(cfg.covers_per_ip_per_hour)
        self._now = time.monotonic

    @property
    def enabled(self) -> bool:
        return self.cfg.cover_price_shannons > 0

    # ---- starting a set ----------------------------------------------------------

    async def start(self, rid: str, client: str) -> dict:
        """Start the set (or its one retry); a set already being made or ready is returned."""
        if not self.enabled:
            raise CoverRefused(400, "covers_off")
        try:
            r = self.requests.get(rid)
        except NotFound:
            raise CoverRefused(404, "not_found") from None
        if r.state != "settled":
            raise CoverRefused(409, "not_settled")
        state = self.store.set_state(rid)
        if state in ("making", "ready"):
            return self.view(rid)
        if state == "unavailable":
            raise CoverRefused(409, "covers_unavailable")
        if not self._quota.take(client, self._now()):
            raise CoverRefused(429, "cover_limit")
        # No await since set_state: start_set cannot find a set another call made meanwhile.
        self.store.start_set(rid)
        self._starting.add(rid)
        try:
            job = await self.broker.submit("cover", {"prompt": cover_prompt(r),
                                                     "count": COVER_COUNT})
        except BrokerError as e:
            log.warning("cover submit failed for %s: %s", rid, e)
            self.store.undo_start(rid)  # nothing was rendered: the attempt is not spent
            self._quota.give_back(client)
            raise CoverRefused(503, "broker_unavailable") from None
        finally:
            self._starting.discard(rid)
        self._jobs[rid] = job
        return self.view(rid)

    # ---- the poll loop -------------------------------------------------------------

    def requeue_on_startup(self) -> None:
        """A set being made when the process died has lost its broker job: it failed (which
        leaves the retry, if it was the first attempt)."""
        for rid in self.store.making_sets():
            self.store.mark_set_failed(rid)
            log.info("cover set for %s lost in a restart; marked failed", rid)

    async def tick(self) -> None:
        await self._payment_pass()
        for rid in self.store.making_sets():
            if rid in self._starting:
                continue
            try:
                await self._poll(rid)
            except Exception:
                log.exception("cover poll failed for %s", rid)

    async def _poll(self, rid: str) -> None:
        job = self._jobs.get(rid)
        if job is None:
            self._fail(rid, "has no broker job")
            return
        try:
            st = await self.broker.status(job)
        except JobNotFound:
            self._fail(rid, "was lost by the broker")
            return
        except BrokerError as e:  # transient: the job may still be running
            log.warning("broker status failed for cover set %s: %s; will retry", rid, e)
            return
        if st.state in ("queued", "running"):
            return
        if st.state == "failed":
            self._fail(rid, f"failed to render: {st.error}")
            return
        try:
            await self._deliver(rid, Path(st.result_path))
        except Exception:
            log.exception("cover set for %s could not be delivered", rid)
            self._fail(rid, "could not be delivered")
            return
        self._jobs.pop(rid, None)
        log.info("cover set ready for %s", rid)

    def _fail(self, rid: str, why: str) -> None:
        self._jobs.pop(rid, None)
        self.store.mark_set_failed(rid)
        log.warning("cover set for %s %s; marked %s", rid, why, self.store.set_state(rid))

    async def _deliver(self, rid: str, result_dir: Path) -> None:
        # Only pending options take new images: an invoiced or settled one keeps its own.
        pending = [c.index for c in self.store.covers(rid) if c.state == "pending"]
        made = await asyncio.to_thread(self._build_files, rid, result_dir, pending)
        for idx, preview, plain in made:
            self.store.mark_ready(rid, idx, preview, plain)

    def _build_files(self, rid: str, result_dir: Path,
                     indices: list[int]) -> list[tuple[int, Path, Path]]:
        made = []
        for idx in indices:
            src = result_dir / f"{idx}.png"
            with Image.open(src) as img:
                if img.format != "PNG" or img.size != COVER_SIZE:
                    raise ValueError(f"{src.name} is not a {COVER_SIZE[0]}x{COVER_SIZE[1]} PNG")
            preview = self.data_dir / preview_name(rid, idx)
            plain = self.work_dir / f"{rid}-c{idx}.png"  # never served
            self._write_atomic(preview, make_image_preview(src), self.work_dir)
            self._write_atomic(plain, src.read_bytes(), self.work_dir)
            made.append((idx, preview, plain))
        return made

    # ---- paying for an option ----------------------------------------------------------

    async def invoice(self, rid: str, idx: str, client: str) -> dict:
        """The hold invoice for one option: made once, and returned again while it is open.

        The caller holds the service's tick lock, so two calls for one option cannot both find
        it `ready`, and the payment pass never sees a row half way through this.
        """
        if not self.enabled or not _INDEX.fullmatch(idx):
            raise CoverRefused(404, "not_found")
        i = int(idx)
        try:
            self.requests.get(rid)
        except NotFound:
            raise CoverRefused(404, "not_found") from None
        if self.store.set_state(rid) != "ready":
            raise CoverRefused(409, "not_ready")
        c = self.store.get(rid, i)
        if c.state == "invoiced":
            if c.invoice_address is None:  # died after storing K, before the node answered
                return await self._issue(c)
            return self._invoice_body(c)
        if c.state != "ready":
            raise CoverRefused(409, "not_ready")
        self._check_open(client)
        k = crypto.new_key()
        ph = crypto.payment_hash(k)
        blob_path = self.data_dir / blob_name(rid, i)
        # 1. the blob under K is on disk (a crash here leaves the row ready; the file is junk
        #    nobody can open and the next invoice overwrites it) ...
        await asyncio.to_thread(self._write_blob, k, Path(c.plain_path), blob_path)
        try:
            self._check_open(client)  # a song request may have been made during the write
        except CoverRefused:
            blob_path.unlink(missing_ok=True)
            raise
        # 2. ... then K, its hash and the blob are stored together, before the node is asked
        #    (no await between the check above and this write) ...
        self.store.set_invoice(rid, i, k, ph, blob_path)
        del k
        self._note_open(client, rid, i, ph)
        # 3. ... then the hold invoice; its address is stored last.
        return await self._issue(self.store.get(rid, i))

    def _check_open(self, client: str) -> None:
        reason = self._open_refusal(client)
        if reason is not None:
            raise CoverRefused(429, reason)

    def _write_blob(self, k: bytes, plain: Path, dest: Path) -> None:
        self._write_atomic(dest, crypto.encrypt_song(k, plain.read_bytes()), self.work_dir)

    async def _issue(self, c: Cover) -> dict:
        try:
            addr = await self.rpc.new_hold_invoice(self.cfg.cover_price_shannons, c.payment_hash,
                                                   INVOICE_DESCRIPTION, self.invoice_expiry_s)
        except FiberRpcError as e:
            log.warning("new_hold_invoice failed for cover %s/%d: %s", c.request_id, c.index, e)
            self._back_to_ready(c)
            with contextlib.suppress(FiberRpcError):  # in case it was created after all
                await self.rpc.cancel(c.payment_hash)
            raise CoverRefused(502, "fiber_unavailable") from None
        self.store.set_invoice_address(c.request_id, c.index, addr)
        return self._invoice_body(self.store.get(c.request_id, c.index))

    def _invoice_body(self, c: Cover) -> dict:
        return {"invoice_address": c.invoice_address, "payment_hash": c.payment_hash,
                "amount_shannons": self.cfg.cover_price_shannons}

    def open_count(self) -> int:
        return len(self.store.list_in({"invoiced"}))

    def is_open(self, rid: str, idx: int, payment_hash: str) -> bool:
        """Is this invoice (not just this option) still open and unpaid?"""
        try:
            c = self.store.get(rid, idx)
        except NotFound:
            return False
        return c.state == "invoiced" and c.payment_hash == payment_hash

    # ---- the payment pass (inside the service tick) ------------------------------------

    async def _payment_pass(self) -> None:
        for c in self.store.list_in({"invoiced"}):
            try:
                await self._on_invoiced(c)
            except Exception:
                log.exception("cover payment pass failed for %s/%d", c.request_id, c.index)

    async def _on_invoiced(self, c: Cover) -> None:
        try:
            status = await self.rpc.invoice_status(c.payment_hash)
        except FiberRpcError as e:
            if self._wall() - (c.invoiced_at or 0.0) > self.stale_invoice_s:
                log.warning("invoice for cover %s/%d unknown long after creation; back to ready",
                            c.request_id, c.index)
                self._back_to_ready(c)
            else:
                log.warning("invoice_status failed for cover %s/%d: %s", c.request_id, c.index, e)
            return
        if status == "Received":
            await self._settle(c)
        elif status == "Paid":  # settled by us before a crash or a lost reply
            self._mark_settled(c)
        elif status in ("Expired", "Cancelled"):
            self._back_to_ready(c)

    async def _settle(self, c: Cover) -> None:
        if c.settle_failures >= MAX_SETTLE_FAILURES:
            await self._give_up(c)
            return
        k = self.store.key(c.request_id, c.index)
        if not self._blob_opens(c, k):
            log.error("cover %s/%d is paid but its blob does not open with K; cancelling",
                      c.request_id, c.index)
            await self._give_up(c)
            return
        try:
            await self.rpc.settle(c.payment_hash, k)
        except Exception as e:  # any error text may echo the preimage: redact, never re-raise
            log.warning("settle failed for cover %s/%d: %s", c.request_id, c.index,
                        self._redact(str(e), k))
            status = await self._status_or_none(c)
            if status == "Paid":
                self._mark_settled(c)
            elif status in ("Expired", "Cancelled"):
                self._back_to_ready(c)
            elif self.store.bump_settle_failures(c.request_id, c.index) >= MAX_SETTLE_FAILURES:
                await self._give_up(c)
            return
        self._mark_settled(c)

    def _blob_opens(self, c: Cover, k: bytes) -> bool:
        if c.blob_path is None:
            return False
        try:
            crypto.decrypt_song(k, Path(c.blob_path).read_bytes())
        except (OSError, crypto.BadBlob):
            return False
        return True

    async def _give_up(self, c: Cover) -> None:
        """Cancel the hold (the payer is refunded) and offer the option again with a new key.
        K is kept until the node has let go of the payment."""
        try:
            await self.rpc.cancel(c.payment_hash)
        except FiberRpcError as e:
            status = await self._status_or_none(c)
            if status == "Paid":
                self._mark_settled(c)
            elif status in ("Expired", "Cancelled"):
                self._back_to_ready(c)
            else:
                log.warning("cancel failed for cover %s/%d: %s; will retry",
                            c.request_id, c.index, e)
            return
        log.info("cancelled cover invoice %s/%d; held payment released", c.request_id, c.index)
        self._back_to_ready(c)

    async def _status_or_none(self, c: Cover) -> str | None:
        try:
            return await self.rpc.invoice_status(c.payment_hash)
        except FiberRpcError:
            return None

    def _mark_settled(self, c: Cover) -> None:
        self.store.transition(c.request_id, c.index, "settled")
        log.info("settled cover %s/%d", c.request_id, c.index)

    def _back_to_ready(self, c: Cover) -> None:
        """Forget K, the hash and the invoice; delete the blob so no stale one is left."""
        blob = self.store.get(c.request_id, c.index).blob_path  # cleared by the transition
        self.store.transition(c.request_id, c.index, "ready")
        if blob is not None:
            try:
                Path(blob).unlink(missing_ok=True)
            except OSError as e:
                log.warning("could not delete old blob for cover %s/%d: %s",
                            c.request_id, c.index, e)

    # ---- the view --------------------------------------------------------------------

    def view(self, rid: str) -> dict | None:
        """The `covers` field of the request view: None when covers are off. Never K, never
        the plain image's path."""
        if not self.enabled:
            return None
        state = self.store.set_state(rid)
        items = []
        if state == "ready":
            for c in self.store.covers(rid):
                has_invoice = c.state in ("invoiced", "settled")
                items.append({"index": c.index, "state": c.state,
                              "preview_url": self._url(c.preview_path),
                              "payment_hash": c.payment_hash if has_invoice else None,
                              "blob_url": self._url(c.blob_path) if has_invoice else None})
        return {"state": state, "price_shannons": self.cfg.cover_price_shannons, "items": items}
