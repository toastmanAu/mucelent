"""Shared client for GPU backends that run in their own long-lived runner subprocess.

Each runner lives in its own venv, so its VRAM is released with certainty: `unload()` ends
the process (EOF, then SIGTERM, then SIGKILL to its whole process group) and raises if it
cannot prove the process is gone. Jobs and results travel as one JSON line each over
stdin/stdout:

  stdout, once loaded:  {"ready": true}
  stdin, one per job:   {"id": str, "out": path, "seconds": int, ...backend fields}
  stdout, one per job:  {"id": str, "ok": true, "wav": path} or {"id": str, "ok": false, "error": msg}

The runner logs to stderr, which is inherited. Subclasses supply the command, environment,
parameter validation (`make_job`) and timeout formula (`default_run_timeout`). A runner whose
result is not one WAV names the job field its timeout scales with (`timeout_field`) and checks
its own result (`check_result`).
"""
from __future__ import annotations

import json
import logging
import os
import queue
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path

from . import BackendError

log = logging.getLogger(__name__)

DEFAULT_VENV_ROOT = "/data/mucelent/venvs"

_EOF = object()


def venv_path(name: str) -> str:
    """`$MUCELENT_VENV_ROOT/<name>` (default root /data/mucelent/venvs)."""
    return str(Path(os.environ.get("MUCELENT_VENV_ROOT", DEFAULT_VENV_ROOT)) / name)


class RunnerBackend:
    """Base class: subclasses set `kind`, `name`, `typical_s` and implement `make_job`."""

    kind: str
    name: str                 # human name used in errors and logs, e.g. "YuE2"
    typical_s: int
    timeout_field = "seconds"   # job field passed to run_timeout()

    def __init__(self, command: list[str], *, env: dict[str, str] | None = None,
                 ready_timeout_s: float = 900.0, run_timeout_s: float | None = None,
                 grace_s: float = 10.0):
        self.command = command
        self._env = env or {}
        self._ready_timeout_s = ready_timeout_s
        self._run_timeout_s = run_timeout_s
        self._grace_s = grace_s
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue = queue.Queue()
        self._lock = threading.Lock()   # serialises load() and run(); held for a whole job
        self._life = threading.Lock()   # guards self._proc only; never held while waiting

    # ------------------------------------------------------------ subclass hooks

    def make_job(self, params: dict, out_dir: Path) -> dict:
        """Validate `params` and return the job (without "id"). Must include "out" and the
        `timeout_field` ("seconds" unless the subclass says otherwise)."""
        raise NotImplementedError

    def default_run_timeout(self, seconds: int) -> float:
        raise NotImplementedError

    def check_result(self, result: dict, job: dict) -> Path:
        """The path of a successful job's output; raise BackendError if it is not there.

        Default: one WAV file at the job's "out" path.
        """
        wav = Path(result.get("wav") or "")
        if wav != Path(job["out"]) or not wav.is_file():
            raise BackendError(f"{self.name} runner reported a missing WAV: {wav}")
        return wav

    def base_env(self) -> dict[str, str]:
        """Environment added to os.environ for the runner; the `env=` argument wins over it."""
        return {"HF_HOME": os.environ.get("HF_HOME", "/data/huggingface-cache"), "HF_HUB_OFFLINE": "1"}

    # ------------------------------------------------------------ public

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    def run_timeout(self, seconds: int) -> float:
        if self._run_timeout_s is not None:
            return self._run_timeout_s
        return self.default_run_timeout(seconds)

    def load(self) -> None:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return
            self._reap()
            env = {**os.environ, **self.base_env(), **self._env}
            try:
                proc = subprocess.Popen(
                    self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None,
                    text=True, bufsize=1, env=env, start_new_session=True)
            except OSError as exc:
                raise BackendError(f"{self.name} runner failed to start: {exc}") from exc
            self._lines = queue.Queue()
            with self._life:
                self._proc = proc
            threading.Thread(target=self._pump, args=(proc, self._lines),
                             name=f"{self.kind}-runner-stdout", daemon=True).start()
            try:
                self._expect(lambda m: m.get("ready") is True, self._ready_timeout_s, "ready")
            except BackendError:
                self._stop()
                raise
            log.info("%s runner ready (pid %s)", self.name, proc.pid)

    def unload(self) -> None:
        """End the runner now, even mid-job: does not wait for the run lock.

        An in-flight run() sees the process die and raises BackendError.
        """
        self._stop()

    def run(self, params: dict, out_dir: Path) -> Path:
        job = {"id": uuid.uuid4().hex, **self.make_job(params, Path(out_dir))}
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None:
                self._reap(proc)
                raise BackendError(f"{self.name} runner is not loaded")
            try:
                proc.stdin.write(json.dumps(job) + "\n")
                proc.stdin.flush()
                result = self._expect(lambda m: m.get("id") == job["id"] and "ok" in m,
                                      self.run_timeout(job[self.timeout_field]), "a result")
            except (BackendError, OSError, ValueError) as exc:  # ValueError: stdin closed by unload()
                self._stop()
                if isinstance(exc, BackendError):
                    raise
                raise BackendError(f"{self.name} runner exited: {exc}") from exc
        if not result["ok"]:
            raise BackendError(f"{self.name} failed: {result.get('error') or 'unknown error'}")
        return self.check_result(result, job)

    # ------------------------------------------------------------ internals

    @staticmethod
    def _pump(proc: subprocess.Popen, lines: queue.Queue) -> None:
        try:
            for line in proc.stdout:
                lines.put(line)
        except (OSError, ValueError):
            pass
        finally:
            lines.put(_EOF)

    def _expect(self, match, timeout_s: float, what: str) -> dict:
        deadline = time.monotonic() + timeout_s
        while True:
            remaining = deadline - time.monotonic()
            try:
                line = self._lines.get(timeout=max(remaining, 0)) if remaining > 0 else None
            except queue.Empty:
                line = None
            if line is None:
                raise BackendError(f"{self.name} runner timed out after {timeout_s:.0f}s waiting for {what}")
            if line is _EOF:
                proc = self._proc
                code = proc.returncode if proc is not None and self._wait(proc, self._grace_s) else None
                raise BackendError(f"{self.name} runner exited (code {code}) while waiting for {what}")
            try:
                msg = json.loads(line)
            except ValueError:
                msg = None
            if isinstance(msg, dict) and match(msg):
                return msg
            log.warning("%s runner: skipping unexpected stdout line %r", self.name, line[:200])

    def _stop(self) -> None:
        """End the runner and its process group. Raises if it cannot prove they are gone.

        Safe to call from any thread, with or without the run lock held.
        """
        with self._life:
            proc = self._proc
        if proc is None:
            return
        if proc.poll() is None:
            try:
                proc.stdin.close()
            except OSError:
                pass
            if not self._wait(proc, self._grace_s):
                self._signal_group(proc, signal.SIGTERM)
                if not self._wait(proc, self._grace_s):
                    self._signal_group(proc, signal.SIGKILL)
                    if not self._wait(proc, 10.0):
                        raise BackendError(
                            f"{self.name} runner pid {proc.pid} survived SIGKILL; GPU may be held")
        self._signal_group(proc, signal.SIGKILL)  # stray children of the runner, if any
        self._reap(proc)

    def _reap(self, proc: subprocess.Popen | None = None) -> None:
        """Forget `proc` (default: the current process) and close its pipes."""
        with self._life:
            if proc is None:
                proc = self._proc
            if self._proc is proc:
                self._proc = None
        if proc is not None:
            for stream in (proc.stdin, proc.stdout):
                try:
                    stream.close()
                except (OSError, ValueError):
                    pass

    @staticmethod
    def _wait(proc: subprocess.Popen, timeout_s: float) -> bool:
        try:
            proc.wait(timeout=timeout_s)
            return True
        except subprocess.TimeoutExpired:
            return False

    @staticmethod
    def _signal_group(proc: subprocess.Popen, sig: int) -> None:
        try:
            os.killpg(proc.pid, sig)  # start_new_session: pgid == pid
        except (ProcessLookupError, PermissionError):
            pass
