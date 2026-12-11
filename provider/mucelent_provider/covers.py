"""Cover art for an unlocked request: render a set of four, keep the full-size images private,
publish small watermarked previews.

A set is started, rendered by the broker's `cover` job, and reported in the request view. Paying
for one option: the full-size image is encrypted under a fresh key K, a hold invoice is made for
sha256(K), and K is revealed by settling once the payment is held and the blob is shown to open
with K. K never leaves this process before that settle.
"""
from __future__ import annotations

import asyncio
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
from .fiber_rpc import FiberRpc, FiberRpcError, says_no_such_invoice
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
                 invoice_expiry_s: int, stale_invoice_s: float, held_ceiling_s: float,
                 broker_loss_s: float,
                 lock: asyncio.Lock):
        self.cfg, self.broker, self.requests, self.store = cfg, broker, requests, store
        self.data_dir, self.work_dir = data_dir, work_dir
        self._write_atomic, self._url = write_atomic, url
        self.rpc, self._redact = rpc, redact
        # The service's open-invoice caps, shared with song requests: a reason to refuse, or None.
        self._open_refusal, self._note_open = open_refusal, note_open
        self.invoice_expiry_s, self.stale_invoice_s = invoice_expiry_s, stale_invoice_s
        self.held_ceiling_s = held_ceiling_s
        # A set whose broker status calls keep failing this long is failed (the song path's bound).
        self.broker_loss_s = broker_loss_s
        self._wall = time.time  # same clock as the store's invoiced_at
        # The service's tick lock: row writes for a new invoice happen under it, node calls not.
        self._lock = lock
        # (request id, option) -> the result of the node call in flight for it. A second caller
        # gets the first one's result; the payment pass leaves the row alone meanwhile.
        self._issuing: dict[tuple[str, int], asyncio.Future] = {}
        self._jobs: dict[str, str] = {}  # request id -> broker job of the set being made
        self._starting: set[str] = set()  # set started, broker job not yet submitted
        self._broker_down_since: dict[str, float] = {}  # request id -> first failed status call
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
        except BaseException:  # cancelled or unexpected: no job id, so undo as above
            self.store.undo_start(rid)
            self._quota.give_back(client)
            raise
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
        except BrokerError as e:  # transient: the job may still be running, up to a bound
            since = self._broker_down_since.setdefault(rid, self._now())
            down = self._now() - since
            if down > self.broker_loss_s:
                self._fail(rid, f"lost its broker for {down:.0f} s")
                return
            log.warning("broker status failed for cover set %s (%.0f s): %s; will retry",
                        rid, down, e)
            return
        self._broker_down_since.pop(rid, None)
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
        self._broker_down_since.pop(rid, None)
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

        An open invoice is answered without the tick lock. A new one is prepared (K, blob, row)
        under the tick lock, which is released before the node is asked; a call that arrives
        while the node call is in flight receives that call's result.
        """
        i = self._checked(rid, idx)
        c = self.store.get(rid, i)
        if c.state == "invoiced" and c.invoice_address is not None:
            return self._invoice_body(c)
        key = (rid, i)
        async with self._lock:
            pending = self._issuing.get(key)
            if pending is None:
                c = await self._prepare(rid, i, client)
                if c.invoice_address is not None:  # issued while this call waited for the lock
                    return self._invoice_body(c)
                pending = asyncio.get_running_loop().create_future()
                self._issuing[key] = pending
                mine = True
            else:
                mine = False
        if not mine:
            return await asyncio.shield(pending)
        try:
            body = await self._issue(c)
        except BaseException as e:  # waiters always get an answer, even if this call is cancelled
            refused = e if isinstance(e, CoverRefused) else CoverRefused(502, "fiber_unavailable")
            pending.set_exception(refused)
            pending.exception()  # retrieved: no "never retrieved" warning when nobody waits
            raise
        finally:
            del self._issuing[key]
        pending.set_result(body)
        return body

    def _checked(self, rid: str, idx: str) -> int:
        if not self.enabled or not _INDEX.fullmatch(idx):
            raise CoverRefused(404, "not_found")
        try:
            self.requests.get(rid)
        except NotFound:
            raise CoverRefused(404, "not_found") from None
        if self.store.set_state(rid) != "ready":
            raise CoverRefused(409, "not_ready")
        return int(idx)

    async def _prepare(self, rid: str, i: int, client: str) -> Cover:
        """Under the tick lock: the row to issue, invoiced with K, its hash and the blob. A row
        already invoiced (with or without an address) is returned as it is."""
        c = self.store.get(rid, i)
        if c.state == "invoiced":
            return c  # no address: died after storing K, or the node was unreachable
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
        #    (no await between the check above and this write). 3. is _issue, outside the lock.
        self.store.set_invoice(rid, i, k, ph, blob_path)
        del k
        self._note_open(client, rid, i, ph)
        return self.store.get(rid, i)

    def _check_open(self, client: str) -> None:
        reason = self._open_refusal(client)
        if reason is not None:
            raise CoverRefused(429, reason)

    def _write_blob(self, k: bytes, plain: Path, dest: Path) -> None:
        self._write_atomic(dest, crypto.encrypt_song(k, plain.read_bytes()), self.work_dir)

    async def _issue(self, c: Cover) -> dict:
        """Ask the node for the hold invoice; store its address. On failure K is forgotten only
        once the node has let go of the hash (it may have made the invoice after all); if it
        cannot be reached the row stays invoiced with no address, for a repeat call or the
        payment pass."""
        failed = None
        try:
            addr = await self.rpc.new_hold_invoice(self.cfg.cover_price_shannons, c.payment_hash,
                                                   INVOICE_DESCRIPTION, self.invoice_expiry_s)
        except FiberRpcError as e:
            failed = e
        if failed is not None:
            log.warning("new_hold_invoice failed for cover %s/%d: %s",
                        c.request_id, c.index, failed)
            if await self._release(c) == "released":
                self._back_to_ready(c)
            raise CoverRefused(502, "fiber_unavailable")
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
            if (c.request_id, c.index) in self._issuing:  # its node call is still in flight
                continue
            try:
                await self._on_invoiced(c)
            except Exception:
                log.exception("cover payment pass failed for %s/%d", c.request_id, c.index)

    async def _on_invoiced(self, c: Cover) -> None:
        status, unknown = None, None
        try:
            status = await self.rpc.invoice_status(c.payment_hash)
        except FiberRpcError as e:
            unknown = e
        if unknown is not None:
            if self._wall() - (c.invoiced_at or 0.0) <= self.stale_invoice_s:
                log.warning("invoice_status failed for cover %s/%d: %s",
                            c.request_id, c.index, unknown)
                return
            # Unknown long after creation. A payment may still be held if the node is merely
            # unreachable: K is forgotten only once the node has let go of the hash.
            released = await self._release(c)
            if released == "released":
                log.warning("invoice for cover %s/%d unknown long after creation; back to ready",
                            c.request_id, c.index)
                self._back_to_ready(c)
            elif released == "paid":
                self._mark_settled(c)
            elif self._wall() - (c.invoiced_at or 0.0) > self.held_ceiling_s:
                # No payment can still be held this long after the invoice was made.
                log.error("invoice for cover %s/%d still unreadable after %d h; back to ready",
                          c.request_id, c.index, self.held_ceiling_s // 3600)
                self._back_to_ready(c)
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
        settle_error = None
        try:
            await self.rpc.settle(c.payment_hash, k)
        except Exception as e:  # any error text may echo the preimage: keep only a redaction
            settle_error = self._redact(str(e), k)
        del k
        if settle_error is None:
            self._mark_settled(c)
            return
        # Outside the except block, so nothing raised from here on can chain the unredacted
        # error into a logged traceback.
        log.warning("settle failed for cover %s/%d: %s", c.request_id, c.index, settle_error)
        status = await self._status_or_none(c)
        if status == "Paid":
            self._mark_settled(c)
        elif status in ("Expired", "Cancelled"):
            self._back_to_ready(c)
        elif self.store.bump_settle_failures(c.request_id, c.index) >= MAX_SETTLE_FAILURES:
            await self._give_up(c)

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
        released = await self._release(c)
        if released == "released":
            self._back_to_ready(c)
        elif released == "paid":
            self._mark_settled(c)

    async def _release(self, c: Cover) -> str:
        """Cancel the invoice. "released" once the node has provably let go of the hash: the
        cancel succeeded, the invoice is Cancelled or Expired, or the node answered "invoice not
        found". "paid" if it was settled. "held" otherwise (e.g. the node is down):
        keep K and try again later."""
        cancel_error = None
        try:
            await self.rpc.cancel(c.payment_hash)
        except FiberRpcError as e:
            cancel_error = e
        if cancel_error is None:
            log.info("cancelled cover invoice %s/%d", c.request_id, c.index)
            return "released"
        status, status_error = None, None
        try:
            status = await self.rpc.invoice_status(c.payment_hash)
        except FiberRpcError as e:
            status_error = e
        if status_error is not None and says_no_such_invoice(status_error):
            return "released"  # the node itself says there is no such invoice
        if status in ("Cancelled", "Expired"):
            return "released"
        if status == "Paid":
            return "paid"
        log.warning("cancel failed for cover %s/%d: %s; will retry",
                    c.request_id, c.index, cancel_error)
        return "held"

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
