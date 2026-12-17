from __future__ import annotations

import argparse
import os

import uvicorn

from .app import create_app, default_work_dir
from .backends.ace import AceBackend
from .backends.flux import FluxBackend
from .backends.sa3 import Sa3Backend
from .backends.text import TextBackend
from .backends.yue2 import Yue2Backend
from .fake import FakeBackend
from .vram import GIB, free_vram_bytes

KINDS = ("lyrics", "song", "song-ace", "instrumental", "cover")


def real_backends() -> dict:
    """GPU backends. Overrides: MUCELENT_TEXT_MODEL, MUCELENT_YUE2_MODEL (id or local path),
    MUCELENT_ACE_VENV and MUCELENT_ACE_MODELS (ACE Music's venv and weights), MUCELENT_SA3_WEIGHTS (local Stable Audio 3 weights dir), MUCELENT_FLUX_WEIGHTS (local
    FLUX.2 klein 4B diffusers dir), MUCELENT_VENV_ROOT."""
    text_model = os.environ.get("MUCELENT_TEXT_MODEL")
    return {
        "lyrics": TextBackend(**({"model": text_model} if text_model else {})),
        "song": Yue2Backend(),  # reads MUCELENT_YUE2_MODEL and MUCELENT_VENV_ROOT itself
        "song-ace": AceBackend(),  # a provider's song engine when it sets song_engine: ace
        "instrumental": Sa3Backend(),  # reads MUCELENT_SA3_WEIGHTS and MUCELENT_VENV_ROOT itself
        "cover": FluxBackend(),  # reads MUCELENT_FLUX_WEIGHTS and MUCELENT_VENV_ROOT itself
    }


# Free GPU memory each model needs before it is loaded, in GiB. Song and instrumental are the
# peaks measured on the RX 7900 XTX (11.2 and 8.4 GiB, 2026-12-11) plus a margin. The text model
# takes whatever is free (22.8 GiB measured) and Ollama spills the rest to the CPU, which is too
# slow for a draft; 18 is a judgement, not a measurement. Cover (FLUX.2 klein 4B, text encoder
# moved off the GPU after each prompt) peaked at 17.38 GiB device-level over its baseline
# (docs/spike-results.md, "Cover art spike", run D): rounded up to 18 plus 1 GiB. Song-ace (ACE
# Music V1 Flash) held 16.76 GiB over baseline from its first render and peaked at 17.12 GiB on
# a 5 min song (docs/spike-results.md, "ACE Music spike"): the same rule gives 19. ACE's vLLM
# sizes its share from the card's total memory, so the figure does not move with what is free.
VRAM_NEED_GIB = {"lyrics": 18.0, "song": 12.0, "song-ace": 19.0, "instrumental": 9.0, "cover": 19.0}


def vram_gate() -> dict:
    """JobQueue options for the free-VRAM gate. MUCELENT_VRAM_CHECK=0 turns it off;
    MUCELENT_VRAM_NEED_GIB="song=12,lyrics=18" overrides needs per kind (0 = unchecked)."""
    if os.environ.get("MUCELENT_VRAM_CHECK", "1").strip() == "0":
        return {}
    need = dict(VRAM_NEED_GIB)
    for part in filter(None, (p.strip() for p in os.environ.get("MUCELENT_VRAM_NEED_GIB", "").split(","))):
        kind, _, value = part.partition("=")
        if kind.strip() not in KINDS:
            raise SystemExit(f"MUCELENT_VRAM_NEED_GIB: unknown kind {kind.strip()!r}")
        try:
            gib = float(value)
        except ValueError:
            raise SystemExit(f"MUCELENT_VRAM_NEED_GIB: {part!r} is not kind=number") from None
        if gib < 0:
            raise SystemExit(f"MUCELENT_VRAM_NEED_GIB: {part!r} is negative")
        need[kind.strip()] = gib
    return {"vram_probe": free_vram_bytes, "vram_need": {k: int(v * GIB) for k, v in need.items()}}


# Seconds a loaded model may sit idle before the broker unloads it. ACE holds ~17.5 GiB (vLLM
# sizes its share from the card's total memory) and its DiT worker busy-polls the GPU at 100%
# while idle: left resident for 5 h on 2026-12-18 it starved the studio's ComfyUI. 600 s matches
# open-palette's worker idle watchdog. Other kinds stay resident until a kind switch, as before.
IDLE_UNLOAD_S = {"song-ace": 600.0}


def idle_unload() -> dict:
    """JobQueue option for idle unloading. MUCELENT_IDLE_UNLOAD_S="song-ace=600,song=300"
    overrides seconds per kind (0 = never unload while idle)."""
    seconds = dict(IDLE_UNLOAD_S)
    for part in filter(None, (p.strip() for p in os.environ.get("MUCELENT_IDLE_UNLOAD_S", "").split(","))):
        kind, sep, value = part.partition("=")
        kind = kind.strip()
        if not sep or kind not in KINDS:
            raise SystemExit(f"MUCELENT_IDLE_UNLOAD_S: {part!r} is not known-kind=seconds")
        try:
            secs = float(value)
        except ValueError:
            raise SystemExit(f"MUCELENT_IDLE_UNLOAD_S: {part!r} is not kind=number") from None
        if secs < 0:
            raise SystemExit(f"MUCELENT_IDLE_UNLOAD_S: {part!r} is negative")
        seconds[kind] = secs
    return {"idle_unload_s": {k: v for k, v in seconds.items() if v > 0}}


def main() -> None:
    p = argparse.ArgumentParser(prog="mucelent-broker")
    p.add_argument("--fake", action="store_true", help="use fake backends for every kind")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8300)
    args = p.parse_args()
    if args.fake:
        backends, gate = {k: FakeBackend(k) for k in KINDS}, {}
    else:
        backends, gate = real_backends(), {**vram_gate(), **idle_unload()}
    uvicorn.run(create_app(backends, default_work_dir(), **gate), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
