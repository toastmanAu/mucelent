"""FLUX.2 klein 4B cover backend: drives broker/flux_runner/run.py inside the flux venv.

The subprocess lifecycle and JSON-lines protocol live in `runner.RunnerBackend`; this module
supplies the command, the parameter validation, the timeout formula and the result check.

Job contract (POST /jobs {"kind": "cover", "params": {...}}):
  prompt  non-empty string, at most 600 characters
  count   integer 1-4 (default 4)
  seed    optional integer in [0, 2**63); image i uses seed + i
The result is a directory holding exactly 0.png ... {count-1}.png, each 1024x1024.
"""
from __future__ import annotations

import os
import struct
from pathlib import Path

from . import BackendError
from .runner import RunnerBackend, venv_path

DEFAULT_WEIGHTS = "/data/mucelent/cache/flux2-klein-4b"
RUNNER = Path(__file__).resolve().parents[2] / "flux_runner" / "run.py"
MAX_PROMPT_CHARS = 600
MIN_COUNT, MAX_COUNT, DEFAULT_COUNT = 1, 4, 4
SIZE = 1024
RESULT_DIR = "cover"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def validate_params(params: dict) -> dict:
    """`{"prompt", "count", "seed"}` from job params; raises BackendError on bad values."""
    prompt = params.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise BackendError("cover needs a non-empty prompt")
    if len(prompt) > MAX_PROMPT_CHARS:
        raise BackendError(f"prompt must be at most {MAX_PROMPT_CHARS} characters")
    count = params.get("count", DEFAULT_COUNT)
    if type(count) is not int or not MIN_COUNT <= count <= MAX_COUNT:
        raise BackendError(f"count must be an integer from {MIN_COUNT} to {MAX_COUNT}")
    seed = params.get("seed")
    if seed is not None and (type(seed) is not int or not 0 <= seed < 2**63):
        raise BackendError("seed must be a non-negative integer")
    return {"prompt": prompt, "count": count, "seed": seed}


def png_size(path: Path) -> tuple[int, int] | None:
    """(width, height) from a PNG's IHDR, or None if the file does not start like a PNG."""
    try:
        with open(path, "rb") as f:
            head = f.read(24)
    except OSError:
        return None
    if len(head) < 24 or head[:8] != PNG_SIGNATURE or head[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", head[16:24])


class FluxBackend(RunnerBackend):
    kind = "cover"
    name = "FLUX.2 klein"
    # Measured on an RX 7900 XTX (ROCm 7.2, torch 2.14.1) through the broker, four 1024x1024
    # images at 4 steps in a fresh runner (the broker reloads on every kind switch), warm MIOpen
    # database: 36.2 s submit-to-done (13.4 s load, 4.1 s prompt encode, 3.0-4.8 s per image).
    # Rounded up to 40.
    typical_s = 40
    timeout_field = "count"

    def __init__(self, venv: str | None = None, weights: str | None = None, *,
                 command: list[str] | None = None, env: dict[str, str] | None = None,
                 ready_timeout_s: float = 600.0, run_timeout_s: float | None = None,
                 grace_s: float = 10.0):
        self.weights = weights or os.environ.get("MUCELENT_FLUX_WEIGHTS") or DEFAULT_WEIGHTS
        venv = venv or venv_path("flux")
        super().__init__(
            command or [str(Path(venv) / "bin" / "python"), "-u", str(RUNNER), "--weights", self.weights],
            env=env, ready_timeout_s=ready_timeout_s, run_timeout_s=run_timeout_s, grace_s=grace_s)

    def base_env(self) -> dict[str, str]:
        # MIOpen's first VAE decode searches for kernels for ~190 s and stores what it finds in
        # these per-user databases; later processes start warm. Pin the runner to the user's
        # databases (MIOpen's own defaults), the ones the spike warmed, unless overridden.
        home = Path.home()
        return {**super().base_env(),
                "MIOPEN_USER_DB_PATH": os.environ.get(
                    "MIOPEN_USER_DB_PATH", str(home / ".config" / "miopen")),
                "MIOPEN_CUSTOM_CACHE_DIR": os.environ.get(
                    "MIOPEN_CUSTOM_CACHE_DIR", str(home / ".cache" / "miopen"))}

    def default_run_timeout(self, count: int) -> float:
        # Cold MIOpen database: 193 s for the first image, ~25 s for the next three, plus the
        # text encoder's trip to the GPU and back. Warm: ~6 s per image.
        return 420.0 + 30.0 * count

    def make_job(self, params: dict, out_dir: Path) -> dict:
        return {**validate_params(params), "out": str((out_dir / RESULT_DIR).resolve())}

    def check_result(self, result: dict, job: dict) -> Path:
        out = Path(job["out"])
        if Path(result.get("dir") or "") != out or not out.is_dir():
            raise BackendError(f"{self.name} runner reported a missing directory: {result.get('dir')}")
        expected = {f"{i}.png" for i in range(job["count"])}
        found = {p.name for p in out.iterdir()}
        if found - expected:
            raise BackendError(f"{self.name} runner left an unexpected file: {sorted(found - expected)[0]}")
        for name in sorted(expected):
            if name not in found:
                raise BackendError(f"{self.name} runner reported a missing image: {name}")
            size = png_size(out / name)
            if size != (SIZE, SIZE):
                raise BackendError(f"{self.name} image {name} is not a {SIZE}x{SIZE} PNG: {size}")
        return out
