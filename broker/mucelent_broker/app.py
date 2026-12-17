from __future__ import annotations

import asyncio
import contextlib
import os
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .queue import Backend, JobQueue

DEFAULT_WORK_DIR = "~/.local/share/mucelent/broker"


def default_work_dir() -> Path:
    return Path(os.environ.get("MUCELENT_BROKER_WORK", DEFAULT_WORK_DIR)).expanduser()


class SubmitBody(BaseModel):
    kind: Literal["lyrics", "song", "song-ace", "instrumental", "cover"]
    params: dict = Field(default_factory=dict)


def create_app(backends: dict[str, Backend], work_dir: Path, **queue_opts) -> FastAPI:
    """queue_opts go to JobQueue (the free-VRAM gate: vram_probe, vram_need, vram_wait_s; and
    idle_unload_s)."""
    queue = JobQueue(backends, work_dir, **queue_opts)

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        task = asyncio.create_task(queue.worker())
        try:
            yield
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    app = FastAPI(title="mucelent-broker", lifespan=lifespan)

    @app.post("/jobs")
    async def submit(body: SubmitBody) -> dict:
        try:
            return {"id": queue.submit(body.kind, body.params)}
        except ValueError as e:  # kind valid but no backend registered
            raise HTTPException(422, str(e)) from e

    @app.get("/jobs/{job_id}")
    async def job(job_id: str) -> dict:
        try:
            s = queue.status(job_id)
        except KeyError:
            raise HTTPException(404, "unknown job") from None
        return {"state": s.state, "queue_position": s.queue_position, "eta_s": s.eta_s,
                "result_path": s.result_path, "error": s.error}

    @app.get("/eta")
    async def eta() -> dict:
        return {"eta_s": queue.eta_s(), "queued": queue.queued_by_kind()}

    return app
