"""YuE2 song backend: drives broker/yue2_runner/run.py inside the YuE2 venv.

The runner is a separate, long-lived process so its VRAM is released with certainty:
`unload()` ends the process (EOF, then SIGTERM, then SIGKILL to its whole process group)
and raises if it cannot prove the process is gone. Jobs and results travel as one JSON
line each over stdin/stdout; the runner logs to stderr, which is inherited.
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

DEFAULT_MODEL = "m-a-p/YuE2-3B"
DEFAULT_VENV_ROOT = "/data/mucelent/venvs"
RUNNER = Path(__file__).resolve().parents[2] / "yue2_runner" / "run.py"
MIN_SECONDS, MAX_SECONDS = 10, 300

_EOF = object()


def _default_venv() -> str:
    return str(Path(os.environ.get("MUCELENT_VENV_ROOT", DEFAULT_VENV_ROOT)) / "yue2")


class Yue2Backend:
    kind = "song"
    # Measured on an RX 7900 XTX (ROCm 7.2, torch 2.14.1), YuE2-3B, 90 s song: 79.8 s render
    # + 10.8 s load (the broker reloads on every kind switch). Rounded to 90.
    typical_s = 90

    def __init__(self, venv: str | None = None, model: str | None = None, *,
                 command: list[str] | None = None, env: dict[str, str] | None = None,
                 ready_timeout_s: float = 900.0, run_timeout_s: float | None = None,
                 grace_s: float = 10.0):
        self.model = model or os.environ.get("MUCELENT_YUE2_MODEL") or DEFAULT_MODEL
        venv = venv or _default_venv()
        self.command = command or [str(Path(venv) / "bin" / "python"), "-u", str(RUNNER),
                                   "--model", self.model]
        self._env = env or {}
        self._ready_timeout_s = ready_timeout_s
        self._run_timeout_s = run_timeout_s
        self._grace_s = grace_s
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue = queue.Queue()
        self._lock = threading.Lock()   # serialises load() and run(); held for a whole job
        self._life = threading.Lock()   # guards self._proc only; never held while waiting

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    def run_timeout(self, seconds: int) -> float:
        if self._run_timeout_s is not None:
            return self._run_timeout_s
        return 300.0 + 8.0 * seconds

    # ------------------------------------------------------------ lifecycle

    def load(self) -> None:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return
            self._reap()
            env = {**os.environ, "HF_HOME": os.environ.get("HF_HOME", "/data/huggingface-cache"),
                   "HF_HUB_OFFLINE": "1", **self._env}
            try:
                proc = subprocess.Popen(
                    self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None,
                    text=True, bufsize=1, env=env, start_new_session=True)
            except OSError as exc:
                raise BackendError(f"YuE2 runner failed to start: {exc}") from exc
            self._lines = queue.Queue()
            with self._life:
                self._proc = proc
            threading.Thread(target=self._pump, args=(proc, self._lines),
                             name="yue2-stdout", daemon=True).start()
            try:
                self._expect(lambda m: m.get("ready") is True, self._ready_timeout_s, "ready")
            except BackendError:
                self._stop()
                raise
            log.info("YuE2 runner ready (pid %s, model %s)", proc.pid, self.model)

    def unload(self) -> None:
        """End the runner now, even mid-job: does not wait for the run lock.

        An in-flight run() sees the process die and raises BackendError.
        """
        self._stop()

    def run(self, params: dict, out_dir: Path) -> Path:
        job = self._job(params, Path(out_dir))
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None:
                self._reap(proc)
                raise BackendError("YuE2 runner is not loaded")
            try:
                proc.stdin.write(json.dumps(job) + "\n")
                proc.stdin.flush()
                result = self._expect(lambda m: m.get("id") == job["id"] and "ok" in m,
                                      self.run_timeout(job["seconds"]), "a result")
            except (BackendError, OSError, ValueError) as exc:  # ValueError: stdin closed by unload()
                self._stop()
                if isinstance(exc, BackendError):
                    raise
                raise BackendError(f"YuE2 runner exited: {exc}") from exc
        if not result["ok"]:
            raise BackendError(f"YuE2 failed: {result.get('error') or 'unknown error'}")
        wav = Path(result.get("wav") or "")
        if wav != Path(job["out"]) or not wav.is_file():
            raise BackendError(f"YuE2 runner reported a missing WAV: {wav}")
        return wav

    # ------------------------------------------------------------ helpers

    @staticmethod
    def _job(params: dict, out_dir: Path) -> dict:
        style, lyrics = params.get("style"), params.get("lyrics")
        if not isinstance(style, str) or not style.strip():
            raise BackendError("song needs a non-empty style")
        if not isinstance(lyrics, str) or not lyrics.strip():
            raise BackendError("song needs non-empty lyrics")
        seconds = params.get("seconds", 90)
        if type(seconds) is not int or not MIN_SECONDS <= seconds <= MAX_SECONDS:
            raise BackendError(f"seconds must be an integer from {MIN_SECONDS} to {MAX_SECONDS}")
        seed = params.get("seed")
        if seed is not None and (type(seed) is not int or not 0 <= seed < 2**63):
            raise BackendError("seed must be a non-negative integer")
        return {"id": uuid.uuid4().hex, "style": style, "lyrics": lyrics, "seconds": seconds,
                "seed": seed, "out": str((out_dir / "song.wav").resolve())}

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
                raise BackendError(f"YuE2 runner timed out after {timeout_s:.0f}s waiting for {what}")
            if line is _EOF:
                proc = self._proc
                code = proc.returncode if proc is not None and self._wait(proc, self._grace_s) else None
                raise BackendError(f"YuE2 runner exited (code {code}) while waiting for {what}")
            try:
                msg = json.loads(line)
            except ValueError:
                msg = None
            if isinstance(msg, dict) and match(msg):
                return msg
            log.warning("YuE2 runner: skipping unexpected stdout line %r", line[:200])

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
                        raise BackendError(f"YuE2 runner pid {proc.pid} survived SIGKILL; GPU may be held")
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
