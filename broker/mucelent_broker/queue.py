"""Single-GPU job queue: one job at a time, model unloaded before a kind switch."""
from __future__ import annotations

import asyncio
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
RETENTION_S = 3600.0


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
    state: JobState = "queued"
    result_path: str | None = None
    error: str | None = None
    finished_at: float | None = None


class JobQueue:
    def __init__(self, backends: dict[str, Backend], work_dir: Path,
                 retention_s: float = RETENTION_S,
                 clock: Callable[[], float] = time.monotonic):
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

    def submit(self, kind: str, params: dict) -> str:
        if kind not in self._backends:
            raise ValueError(f"unknown job kind: {kind!r}")
        self._purge()
        job = _Job(uuid.uuid4().hex, kind, params, next(self._seq))
        self._jobs[job.id] = job
        self._queued.append(job)
        self._wake.set()
        return job.id

    def status(self, job_id: str) -> JobStatus:
        self._purge()
        job = self._jobs[job_id]  # KeyError if unknown or expired
        if job.state == "queued":
            ahead = self._queued.index(job)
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

    def _typical(self, job: _Job) -> int:
        return int(self._backends[job.kind].typical_s)

    def _eta_through(self, job: _Job) -> int:
        total = self._typical(self._running) if self._running else 0
        for j in self._queued:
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
                await self._wake.wait()
            job = self._queued.pop(0)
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

    async def _execute(self, job: _Job) -> Path:
        backend = self._backends[job.kind]
        if self._loaded != job.kind:
            if self._loaded is not None:
                prev = self._backends[self._loaded]
                self._loaded = None  # even if unload raises, treat GPU as empty
                await asyncio.to_thread(prev.unload)
            await asyncio.to_thread(backend.load)
            self._loaded = job.kind
        out_dir = self._work_dir / job.id
        out_dir.mkdir(parents=True, exist_ok=True)
        return await asyncio.to_thread(backend.run, job.params, out_dir)
