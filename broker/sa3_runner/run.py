"""Stable Audio 3 instrumental runner: a long-lived process inside the SA3 venv.

Protocol (one JSON object per line, see broker/runner_common.py):
  stdout, once loaded:  {"ready": true}
  stdin, one per job:   {"id": str, "style": str, "seconds": int, "seed": int|null, "out": path}
  stdout, one per job:  {"id": str, "ok": true, "wav": path} or {"id": str, "ok": false, "error": msg}

Weights are loaded from a local directory (model.safetensors, model_config.json and the bundled
t5gemma-b-b-ul2 text encoder); nothing is fetched from Hugging Face.

This file must stay importable without torch, so the pure helpers below can be unit tested
from the broker's own venv.
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import random
import sys
import time
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parents[1]))  # broker/, for runner_common
import runner_common  # noqa: E402 - standard library only

MIN_SECONDS = 5
DURATION_PADDING_S = 6.0     # upstream generate() default: renders seconds + 6 s, capped at sample_size
PEAK_CEILING = 0.98          # scale down instead of hard-clipping at 16-bit
# Upstream clamps decoded audio to [-1, 1] inside generate(). The decoder output is scaled
# down by this power of two before that clamp and back up after it, so peaks above full
# scale survive to be scaled (not clipped) under PEAK_CEILING.
DECODE_HEADROOM = 8.0
FADE_OUT_S = 0.05            # de-click the cut at the requested length
TEXT_ENCODER_DIR = "t5gemma-b-b-ul2"

_log = runner_common.make_log("sa3-runner")


def max_seconds(cfg: dict) -> int:
    """Longest request: the model's window (sample_size / sample_rate) minus the duration padding."""
    return math.floor(int(cfg["sample_size"]) / int(cfg["sample_rate"]) - DURATION_PADDING_S)


def localise_config(cfg: dict, weights: str) -> dict:
    """Copy of `cfg` whose T5Gemma conditioner loads from the bundled local encoder, not the Hub."""
    out = copy.deepcopy(cfg)
    for cond in out["model"]["conditioning"]["configs"]:
        if cond.get("type") == "t5gemma":
            conf = cond.setdefault("config", {})
            subfolder = conf.pop("subfolder", None) or TEXT_ENCODER_DIR
            conf.pop("repo_id", None)
            conf["model_path"] = str(Path(weights) / subfolder)
    return out


def validate_job(job: object, max_s: int) -> dict:
    if not isinstance(job, dict):
        raise ValueError("job must be a JSON object")
    for field in ("style", "out"):
        if not isinstance(job.get(field), str) or not job[field].strip():
            raise ValueError(f"{field} must be a non-empty string")
    seconds = job.get("seconds")
    if type(seconds) is not int or not MIN_SECONDS <= seconds <= max_s:
        raise ValueError(f"seconds must be an integer from {MIN_SECONDS} to {max_s}")
    seed = job.get("seed")
    if seed is not None and (type(seed) is not int or not 0 <= seed < 2**63):
        raise ValueError("seed must be an integer in [0, 2**63)")
    return job


# ---------------------------------------------------------------- GPU side (SA3 venv only)

def _to_output(audio, rate: int, seconds: int):
    """[2, N] float -> [M, 2] float32, cut to `seconds`, faded at the cut, under PEAK_CEILING."""
    import numpy as np

    out = np.asarray(audio, dtype=np.float64).T[: seconds * rate].copy()
    n = min(len(out), int(FADE_OUT_S * rate))
    if n:
        out[len(out) - n:] *= np.linspace(1.0, 0.0, n)[:, None]
    peak = float(np.abs(out).max(initial=0.0))
    if peak > PEAK_CEILING:
        out *= PEAK_CEILING / peak
    return out.astype(np.float32), peak


def _add_decode_headroom(model) -> None:
    pre = model.model.pretransform
    decode = pre.decode

    def quieter(*args, **kwargs):
        return decode(*args, **kwargs) * (1.0 / DECODE_HEADROOM)

    pre.decode = quieter


def _render(model, cfg: dict, job: dict) -> dict:
    import numpy as np
    import soundfile as sf
    import torch

    seed = job["seed"] if job.get("seed") is not None else random.randrange(2**31)
    rate = int(cfg["sample_rate"])
    torch.cuda.reset_peak_memory_stats()
    start = time.perf_counter()
    result = model.generate(prompt=job["style"].strip(), duration=job["seconds"], seed=seed,
                            sample_size=int(cfg["sample_size"]))
    torch.cuda.synchronize()
    wall = time.perf_counter() - start
    raw = np.asarray(result[0].float().cpu()) * DECODE_HEADROOM
    if float(np.abs(raw).max(initial=0.0)) >= DECODE_HEADROOM:
        _log(f"job {job.get('id')}: decoder output reached {DECODE_HEADROOM}x full scale and was clipped")
    audio, peak = _to_output(raw, rate, job["seconds"])
    out = job["out"]
    tmp = f"{out}.part.wav"
    sf.write(tmp, audio, rate, subtype="PCM_16")
    os.replace(tmp, out)
    vram = torch.cuda.max_memory_allocated() / 2**30
    _log(f"job {job.get('id')}: {len(audio) / rate:.1f}s audio in {wall:.1f}s, seed {seed}, "
         f"decoded peak {peak:.3f}, peak VRAM allocated {vram:.2f} GiB")
    return {"ok": True, "wav": out, "seed": seed, "audio_s": round(len(audio) / rate, 2),
            "wall_s": round(wall, 1), "peak_vram_gib": round(vram, 2)}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--weights", default="/data/models/stable-audio-3/medium")
    args = p.parse_args()

    reply = runner_common.reserve_stdout()      # upstream prints at import time; keep it off stdout

    with open(Path(args.weights) / "model_config.json") as f:
        cfg = localise_config(json.load(f), args.weights)
    top = max_seconds(cfg)

    import torch
    from stable_audio_3.loading_utils import load_diffusion_cond
    from stable_audio_3.model import StableAudioModel

    if not torch.cuda.is_available():
        _log("no GPU visible to torch")
        sys.exit(2)
    start = time.perf_counter()
    # The library's own from_pretrained() resolves weights on the Hub by model name; load the
    # local checkpoint with its loader instead and wrap it the same way.
    net = load_diffusion_cond(cfg, str(Path(args.weights) / "model.safetensors"),
                              device="cuda", model_half=True)
    model = StableAudioModel(net, cfg, "cuda", True)
    _add_decode_headroom(model)
    _log(f"loaded {args.weights} on {torch.cuda.get_device_name(0)} in "
         f"{time.perf_counter() - start:.1f}s (max {top}s)")
    reply({"ready": True})

    runner_common.serve(reply, lambda job: _render(model, cfg, validate_job(job, top)), _log)


if __name__ == "__main__":
    main()
