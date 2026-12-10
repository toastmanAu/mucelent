"""YuE2 song backend: drives broker/yue2_runner/run.py inside the YuE2 venv.

The subprocess lifecycle and JSON-lines protocol live in `runner.RunnerBackend`; this module
supplies only the command, the parameter validation and the timeout formula.
"""
from __future__ import annotations

import os
from pathlib import Path

from . import BackendError
from .runner import RunnerBackend, venv_path

DEFAULT_MODEL = "m-a-p/YuE2-3B"
RUNNER = Path(__file__).resolve().parents[2] / "yue2_runner" / "run.py"
MIN_SECONDS, MAX_SECONDS = 10, 300


class Yue2Backend(RunnerBackend):
    kind = "song"
    name = "YuE2"
    # Measured on an RX 7900 XTX (ROCm 7.2, torch 2.14.1), YuE2-3B, 90 s song: 79.8 s render
    # + 10.8 s load (the broker reloads on every kind switch). Rounded to 90.
    typical_s = 90

    def __init__(self, venv: str | None = None, model: str | None = None, *,
                 command: list[str] | None = None, env: dict[str, str] | None = None,
                 ready_timeout_s: float = 900.0, run_timeout_s: float | None = None,
                 grace_s: float = 10.0):
        self.model = model or os.environ.get("MUCELENT_YUE2_MODEL") or DEFAULT_MODEL
        venv = venv or venv_path("yue2")
        super().__init__(
            command or [str(Path(venv) / "bin" / "python"), "-u", str(RUNNER), "--model", self.model],
            env=env, ready_timeout_s=ready_timeout_s, run_timeout_s=run_timeout_s, grace_s=grace_s)

    def default_run_timeout(self, seconds: int) -> float:
        return 300.0 + 8.0 * seconds

    def make_job(self, params: dict, out_dir: Path) -> dict:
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
        return {"style": style, "lyrics": lyrics, "seconds": seconds, "seed": seed,
                "out": str((out_dir / "song.wav").resolve())}
