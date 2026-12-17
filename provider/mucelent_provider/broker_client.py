"""Async HTTP client for the GPU broker (Task 7's /jobs and /eta routes)."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, get_args

import httpx

JobKind = Literal["lyrics", "song", "song-ace", "instrumental", "cover"]
JobState = Literal["queued", "running", "done", "failed"]
_STATES = frozenset(get_args(JobState))


class BrokerError(Exception):
    """The broker is unreachable or answered something malformed."""


class JobNotFound(BrokerError):
    """The broker does not know this job (e.g. it restarted)."""


@dataclass(frozen=True)
class JobStatus:
    state: JobState
    queue_position: int | None
    eta_s: int | None
    result_path: str | None
    error: str | None


class BrokerClient:
    def __init__(self, url: str, timeout: float = 10.0):
        self._url = url.rstrip("/")
        self._timeout = timeout

    async def _request(self, method: str, path: str, json: Any = None) -> dict:
        try:
            async with httpx.AsyncClient(timeout=self._timeout) as client:
                resp = await client.request(method, self._url + path, json=json)
        except httpx.HTTPError as e:
            raise BrokerError(f"broker {method} {path} failed: {e}") from e
        if resp.status_code == 404:
            raise JobNotFound(path)
        if resp.status_code >= 400:
            raise BrokerError(f"broker {method} {path} returned {resp.status_code}")
        try:
            body = resp.json()
        except ValueError as e:
            raise BrokerError(f"broker {method} {path}: invalid JSON") from e
        if not isinstance(body, dict):
            raise BrokerError(f"broker {method} {path}: expected an object")
        return body

    async def submit(self, kind: JobKind, params: dict) -> str:
        body = await self._request("POST", "/jobs", {"kind": kind, "params": params})
        job_id = body.get("id")
        if not isinstance(job_id, str) or not job_id:
            raise BrokerError("broker submit: missing job id")
        return job_id

    async def status(self, job_id: str) -> JobStatus:
        body = await self._request("GET", f"/jobs/{job_id}")
        state = body.get("state")
        if state not in _STATES:
            raise BrokerError(f"broker status: unknown state {state!r}")
        result_path = body.get("result_path")
        if state == "done" and not isinstance(result_path, str):
            raise BrokerError("broker status: done without result_path")
        return JobStatus(state, body.get("queue_position"), body.get("eta_s"),
                         result_path, body.get("error"))

    async def queue_eta_s(self) -> int:
        body = await self._request("GET", "/eta")
        eta = body.get("eta_s")
        if not isinstance(eta, int) or isinstance(eta, bool):
            raise BrokerError("broker eta: eta_s is not an integer")
        return eta

    async def queue_load(self) -> tuple[int, int]:
        """(total queue ETA in seconds, number of queued lyrics jobs)."""
        body = await self._request("GET", "/eta")
        eta = body.get("eta_s")
        if not isinstance(eta, int) or isinstance(eta, bool):
            raise BrokerError("broker eta: eta_s is not an integer")
        queued = body.get("queued", {})  # absent from an older broker: no backlog known
        if not isinstance(queued, dict):
            raise BrokerError("broker eta: queued is not an object")
        lyrics = queued.get("lyrics", 0)
        if not isinstance(lyrics, int) or isinstance(lyrics, bool) or lyrics < 0:
            raise BrokerError("broker eta: queued lyrics is not a count")
        return eta, lyrics
