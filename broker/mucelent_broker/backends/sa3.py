"""Stable Audio 3 instrumental backend: drives broker/sa3_runner/run.py inside the SA3 venv.

The subprocess lifecycle and JSON-lines protocol live in `runner.RunnerBackend`; this module
supplies the command, the parameter validation and the timeout formula. The longest request
is read from the weights' own model_config.json, the same way the runner reads it.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path

from . import BackendError
from .runner import RunnerBackend, venv_path

DEFAULT_WEIGHTS = "/data/models/stable-audio-3/medium"
RUNNER = Path(__file__).resolve().parents[2] / "sa3_runner" / "run.py"
MIN_SECONDS = 5
DURATION_PADDING_S = 6.0   # upstream generate() renders seconds + 6 s, capped at sample_size
DEFAULT_SECONDS = 60


class Sa3Backend(RunnerBackend):
    kind = "instrumental"
    name = "Stable Audio 3"
    # Measured on an RX 7900 XTX (ROCm 7.2, torch 2.14.1), medium, 60 s instrumental in a fresh
    # runner (the broker reloads on every kind switch): 12.3 s load + 2.4 s render = 14.7 s.
    typical_s = 15

    def __init__(self, venv: str | None = None, weights: str | None = None, *,
                 command: list[str] | None = None, env: dict[str, str] | None = None,
                 ready_timeout_s: float = 600.0, run_timeout_s: float | None = None,
                 grace_s: float = 10.0):
        self.weights = weights or os.environ.get("MUCELENT_SA3_WEIGHTS") or DEFAULT_WEIGHTS
        venv = venv or venv_path("sa3")
        super().__init__(
            command or [str(Path(venv) / "bin" / "python"), "-u", str(RUNNER), "--weights", self.weights],
            env=env, ready_timeout_s=ready_timeout_s, run_timeout_s=run_timeout_s, grace_s=grace_s)
        self._max_seconds: int | None = None

    def base_env(self) -> dict[str, str]:
        # Triton autotunes flex_attention on first use (no flash-attn on ROCm); keep its cache
        # somewhere that survives a reboot. See docs/rocm-notes.md.
        return {**super().base_env(),
                "TORCHINDUCTOR_CACHE_DIR": os.environ.get(
                    "TORCHINDUCTOR_CACHE_DIR", "/data/mucelent/cache/sa3-inductor")}

    @property
    def max_seconds(self) -> int:
        """Longest request the model can render: its window minus upstream's duration padding."""
        if self._max_seconds is None:
            path = Path(self.weights) / "model_config.json"
            try:
                cfg = json.loads(path.read_text())
                size, rate = int(cfg["sample_size"]), int(cfg["sample_rate"])
            except (OSError, ValueError, KeyError, TypeError) as exc:
                raise BackendError(f"cannot read {path}: {exc}") from exc
            self._max_seconds = math.floor(size / rate - DURATION_PADDING_S)
        return self._max_seconds

    def default_run_timeout(self, seconds: int) -> float:
        return 180.0 + 2.0 * seconds

    def make_job(self, params: dict, out_dir: Path) -> dict:
        style = params.get("style")
        if not isinstance(style, str) or not style.strip():
            raise BackendError("instrumental needs a non-empty style")
        seconds = params.get("seconds", DEFAULT_SECONDS)
        top = self.max_seconds
        if type(seconds) is not int or not MIN_SECONDS <= seconds <= top:
            raise BackendError(f"seconds must be an integer from {MIN_SECONDS} to {top}")
        seed = params.get("seed")
        if seed is not None and (type(seed) is not int or not 0 <= seed < 2**63):
            raise BackendError("seed must be a non-negative integer")
        return {"style": style, "seconds": seconds, "seed": seed,
                "out": str((out_dir / "instrumental.wav").resolve())}
