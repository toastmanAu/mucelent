"""Single-GPU job queue: one job at a time, model unloaded before a kind switch."""
from __future__ import annotations

import asyncio
import contextlib
import itertools
import logging
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Literal, Protocol

log = logging.getLogger(__name__)

JobState = Literal["queued", "running", "done", "failed"]
ERROR_MAX = 500
GIB = 2**30
RETENTION_S = 3600.0
# Free/cheap jobs (lyrics drafts, cover previews); paid renders (song, instrumental) run ahead
# of them.
LOW_PRIORITY_KINDS = frozenset({"lyrics", "cover"})


class Backend(Protocol):
    kind: str
    typical_s: int

    def load(self) -> None: ...
    def unload(self) -> None: ...
    def run(self, params: dict, out_dir: Path) -> Path: ...


@dataclass(frozen=True)
class JobStatus:
    state: JobState
    queue_position: int | None  # 0 = running, 1..n = place among queued jobs
    eta_s: int | None  # sum of typical_s of jobs ahead plus its own (None once finished)
    result_path: str | None
    error: str | None


@dataclass
class _Job:
    id: str
    kind: str
    params: dict
    seq: int
    submitted_at: float = 0.0
    state: JobState = "queued"
    result_path: str | None = None
    error: str | None = None
    finished_at: float | None = None


class JobQueue:
    # A low-priority (lyrics or cover) job that has waited this long goes next, ahead of newer paid work, so a stream
    # of paid renders can never starve it (a paid lyrics iteration rides on this kind too).
    LYRICS_MAX_WAIT_S = 120.0

    def __init__(self, backends: dict[str, Backend], work_dir: Path,
                 retention_s: float = RETENTION_S,
                 clock: Callable[[], float] = time.monotonic,
                 vram_probe: Callable[[], int | None] | None = None,
                 vram_need: dict[str, int] | None = None,
                 vram_wait_s: float = 120.0, vram_poll_s: float = 2.0,
                 idle_unload_s: dict[str, float] | None = None):
        self._backends = backends
        self._work_dir = Path(work_dir)
        self._retention_s = retention_s
        self._clock = clock
        self._jobs: dict[str, _Job] = {}
        self._queued: list[_Job] = []  # FIFO of waiting jobs
        self._running: _Job | None = None
        self._wake = asyncio.Event()
        self._seq = itertools.count()
        self._loaded: str | None = None  # kind currently resident on the GPU
        # Free-VRAM gate: before loading a kind listed in vram_need, wait until that much is free.
        self._vram_probe = vram_probe
        self._vram_need = dict(vram_need or {})
        self._vram_wait_s = vram_wait_s
        self._vram_poll_s = vram_poll_s
        # Idle unload: a kind listed here is unloaded once the queue has been empty this many
        # seconds after its last job, so a resident model does not hold the GPU between bursts.
        self._idle_unload_s = {k: v for k, v in (idle_unload_s or {}).items() if v and v > 0}

    def submit(self, kind: str, params: dict) -> str:
        if kind not in self._backends:
            raise ValueError(f"unknown job kind: {kind!r}")
        self._purge()
        job = _Job(uuid.uuid4().hex, kind, params, next(self._seq), self._clock())
        self._jobs[job.id] = job
        self._queued.append(job)
        self._wake.set()
        return job.id

    def status(self, job_id: str) -> JobStatus:
        self._purge()
        job = self._jobs[job_id]  # KeyError if unknown or expired
        if job.state == "queued":
            ahead = self._run_order().index(job)
            return JobStatus("queued", ahead + 1, self._eta_through(job), None, None)
        if job.state == "running":
            return JobStatus("running", 0, self._typical(job), None, None)
        return JobStatus(job.state, None, None, job.result_path, job.error)

    def eta_s(self) -> int:
        """Total typical seconds of all queued and running work."""
        total = sum(self._typical(j) for j in self._queued)
        if self._running:
            total += self._typical(self._running)
        return total

    def queued_by_kind(self) -> dict[str, int]:
        """How many jobs of each kind are waiting (not running)."""
        counts: dict[str, int] = {}
        for j in self._queued:
            counts[j.kind] = counts.get(j.kind, 0) + 1
        return counts

    def _run_order(self) -> list[_Job]:
        """Queued jobs in the order the worker will take them, as of now.

        Aged low-priority jobs first (FIFO), then paid kinds (FIFO), then the rest (FIFO).
        """
        now = self._clock()
        aged, paid, low = [], [], []
        for j in self._queued:
            if j.kind not in LOW_PRIORITY_KINDS:
                paid.append(j)
            elif now - j.submitted_at >= self.LYRICS_MAX_WAIT_S:
                aged.append(j)
            else:
                low.append(j)
        return aged + paid + low

    def _typical(self, job: _Job) -> int:
        return int(self._backends[job.kind].typical_s)

    def _eta_through(self, job: _Job) -> int:
        total = self._typical(self._running) if self._running else 0
        for j in self._run_order():
            total += self._typical(j)
            if j is job:
                break
        return total

    def _purge(self) -> None:
        now = self._clock()
        stale = [i for i, j in self._jobs.items()
                 if j.finished_at is not None and now - j.finished_at >= self._retention_s]
        for i in stale:
            del self._jobs[i]

    async def worker(self) -> None:
        while True:
            while not self._queued:
                self._wake.clear()
                idle_s = self._idle_unload_s.get(self._loaded) if self._loaded else None
                if idle_s is None:
                    await self._wake.wait()
                    continue
                try:
                    await asyncio.wait_for(self._wake.wait(), idle_s)
                except asyncio.TimeoutError:
                    await self._unload_idle()
            job = self._run_order()[0]
            self._queued.remove(job)
            job.state = "running"
            self._running = job
            try:
                path = await self._execute(job)
                job.result_path = str(Path(path).resolve())
                job.state = "done"
            except Exception as exc:  # backend failure must not kill the queue
                log.warning("job %s (%s) failed: %s", job.id, job.kind, exc)
                job.error = (str(exc) or type(exc).__name__)[:ERROR_MAX]
                job.state = "failed"
            finally:
                job.finished_at = self._clock()
                self._running = None

    async def _unload_idle(self) -> None:
        kind, self._loaded = self._loaded, None  # even if unload raises, treat GPU as empty
        if kind is None:
            return
        log.info("unloading %s after %.0f s idle", kind, self._idle_unload_s.get(kind, 0))
        try:
            await asyncio.to_thread(self._backends[kind].unload)
        except Exception as exc:  # the next job of this kind loads afresh either way
            log.warning("idle unload of %s failed: %s", kind, exc)

    async def _wait_for_vram(self, kind: str) -> None:
        """Hold a model load until the GPU has room for it; give up after vram_wait_s.

        Another program can hold GPU memory, and a just-unloaded model can take a moment to let
        go. Loading into too little memory fails or spills over, so wait first. Kinds with no
        stated need, and hosts whose free memory cannot be read, are not checked.
        """
        need = self._vram_need.get(kind)
        if self._vram_probe is None or not need:
            return
        deadline = time.monotonic() + self._vram_wait_s
        waiting = False
        while True:
            free = await asyncio.to_thread(self._vram_probe)
            if free is None or free >= need:
                return
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"not enough free GPU memory for {kind}: need {need / GIB:.1f} GiB, "
                    f"{free / GIB:.1f} GiB free after waiting {self._vram_wait_s:.0f} s")
            if not waiting:
                waiting = True
                log.warning("waiting for GPU memory before loading %s: need %.1f GiB, %.1f GiB free",
                            kind, need / GIB, free / GIB)
            await asyncio.sleep(self._vram_poll_s)

    async def _execute(self, job: _Job) -> Path:
        backend = self._backends[job.kind]
        if self._loaded != job.kind:
            if self._loaded is not None:
                prev = self._backends[self._loaded]
                self._loaded = None  # even if unload raises, treat GPU as empty
                await asyncio.to_thread(prev.unload)
            await self._wait_for_vram(job.kind)
            await asyncio.to_thread(backend.load)
            self._loaded = job.kind
        out_dir = self._work_dir / job.id
        out_dir.mkdir(parents=True, exist_ok=True)
        try:
            return await asyncio.to_thread(backend.run, job.params, out_dir)
        except Exception:
            # A failed run may have killed the runner (crash, out of memory, timeout). Treat the
            # GPU as empty so the next job of this kind loads afresh, and free whatever is left.
            self._loaded = None
            with contextlib.suppress(Exception):
                await asyncio.to_thread(backend.unload)
            raise
