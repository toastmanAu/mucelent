"""Shared runner-side protocol for the GPU runners (yue2_runner, sa3_runner, flux_runner run.py).

Each runner runs inside its own venv, so this module uses the standard library only. It is
imported by path: the runner scripts put this directory on sys.path before importing it.

Protocol (one JSON object per line):
  stdout, once loaded:  {"ready": true}
  stdin, one per job:   {"id": str, ...}
  stdout, one per job:  {"id": str, "ok": true, ...} or {"id": str, "ok": false, "error": msg}

`reserve_stdout()` must be called before any heavy library is imported: it keeps a private
duplicate of fd 1 for the protocol and points fd 1 (and sys.stdout) at stderr, so library
prints, C-level writes and partial lines can never corrupt a protocol line. EOF on stdin
means "exit now".
"""
from __future__ import annotations

import json
import os
import sys
from typing import Callable

Reply = Callable[[dict], None]


def reserve_stdout() -> Reply:
    """Take stdout for the protocol; send everything else written to fd 1 to stderr."""
    proto = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr

    def reply(obj: dict) -> None:
        proto.write(json.dumps(obj) + "\n")
        proto.flush()

    return reply


def make_log(tag: str) -> Callable[[str], None]:
    def log(msg: str) -> None:
        print(f"[{tag}] {msg}", file=sys.stderr, flush=True)
    return log


def serve(reply: Reply, handle: Callable[[object], dict], log: Callable[[str], None]) -> None:
    """Answer each stdin job with `handle(job)`; one failing job does not end the runner."""
    for line in sys.stdin:
        if not line.strip():
            continue
        job_id = None
        try:
            job = json.loads(line)
            job_id = job.get("id") if isinstance(job, dict) else None
            result = handle(job)
        except Exception as exc:  # one bad job must not take the runner down
            log(f"job {job_id} failed: {exc!r}")
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:500]}
        reply({"id": job_id, **result})
    log("stdin closed, exiting")
