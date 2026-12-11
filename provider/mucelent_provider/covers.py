"""Cover art for an unlocked request: render a set of four, keep the full-size images private,
publish small watermarked previews.

Paying for an option (hold invoice, encrypt, settle) is built on top of this; here a set is
started, rendered by the broker's `cover` job, and reported in the request view.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Callable
from pathlib import Path

from PIL import Image

from .broker_client import BrokerClient, BrokerError, JobNotFound
from .config import ProviderConfig
from .cover_store import COVER_COUNT, CoverStore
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
                 url: Callable[[str | None], str | None]):
        self.cfg, self.broker, self.requests, self.store = cfg, broker, requests, store
        self.data_dir, self.work_dir = data_dir, work_dir
        self._write_atomic, self._url = write_atomic, url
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
