"""ACE Music V1 Flash song backend: drives broker/ace_runner/run.py inside ACE's own venv.

A second song engine beside YuE2, under its own job kind ("song-ace") so the queue gives it its
own free-VRAM need, typical time and model swap. The subprocess lifecycle and JSON-lines protocol
live in `runner.RunnerBackend`. ACE starts its language model (vLLM) and audio model as child
processes of the runner in the runner's process group, so `unload()`'s group kill ends them too.

Licence: the ACE Music v1 Flash Community License requires the text "ACE Music" linked to
https://acemusic.ai where users create or play music; the web app shows it for providers whose
song engine is ACE.
"""
from __future__ import annotations

import os
from pathlib import Path

from . import BackendError
from .runner import RunnerBackend

DEFAULT_VENV = "/data/ace-music/.venv"
DEFAULT_MODELS = "/data/ace-music/models"
RUNNER = Path(__file__).resolve().parents[2] / "ace_runner" / "run.py"
MIN_SECONDS, MAX_SECONDS = 10, 300
DEFAULT_SECONDS = 90
# ACE's own prompt limits: the caption alone, and caption + lyrics together.
MAX_STYLE_CHARS = 1000
MAX_TEXT_CHARS = 4096


class AceBackend(RunnerBackend):
    kind = "song-ace"
    name = "ACE Music"
    # Measured on an RX 7900 XTX, 2026-12-17: 60 s song in 33.8 s from cold (models load on the
    # first render), 120 s in 39.1 s and 300 s in 100.0 s warm. A 90 s song, usually cold since
    # the broker swaps models between kinds: rounded to 45.
    typical_s = 45

    def __init__(self, venv: str | None = None, models: str | None = None, *,
                 command: list[str] | None = None, env: dict[str, str] | None = None,
                 ready_timeout_s: float = 600.0, run_timeout_s: float | None = None,
                 grace_s: float = 10.0):
        venv = venv or os.environ.get("MUCELENT_ACE_VENV") or DEFAULT_VENV
        self.models = models or os.environ.get("MUCELENT_ACE_MODELS") or DEFAULT_MODELS
        super().__init__(
            command or [str(Path(venv) / "bin" / "python"), "-u", str(RUNNER), "--models", self.models],
            env=env, ready_timeout_s=ready_timeout_s, run_timeout_s=run_timeout_s, grace_s=grace_s)

    def default_run_timeout(self, seconds: int) -> float:
        # A cold start (vLLM kernel compile) can take minutes; then ~3x faster than real time.
        return 420.0 + 2.0 * seconds

    def make_job(self, params: dict, out_dir: Path) -> dict:
        style, lyrics = params.get("style"), params.get("lyrics")
        if not isinstance(style, str) or not style.strip():
            raise BackendError("song needs a non-empty style")
        if not isinstance(lyrics, str) or not lyrics.strip():
            raise BackendError("song needs non-empty lyrics")
        if len(style) > MAX_STYLE_CHARS:
            raise BackendError(f"style must be at most {MAX_STYLE_CHARS} characters")
        if len(style) + len(lyrics) > MAX_TEXT_CHARS:
            raise BackendError(f"style and lyrics together must be at most {MAX_TEXT_CHARS} characters")
        seconds = params.get("seconds", DEFAULT_SECONDS)
        if type(seconds) is not int or not MIN_SECONDS <= seconds <= MAX_SECONDS:
            raise BackendError(f"seconds must be an integer from {MIN_SECONDS} to {MAX_SECONDS}")
        seed = params.get("seed")
        if seed is not None and (type(seed) is not int or not 0 <= seed < 2**32):  # ACE seeds are 32-bit
            raise BackendError("seed must be an integer from 0 to 2**32 - 1")
        return {"style": style, "lyrics": lyrics, "seconds": seconds, "seed": seed,
                "out": str((out_dir / "song.wav").resolve())}
