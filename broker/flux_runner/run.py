"""FLUX.2 klein 4B cover runner: a long-lived process inside the flux venv.

Protocol (one JSON object per line, see broker/runner_common.py):
  stdout, once loaded:  {"ready": true}
  stdin, one per job:   {"id": str, "prompt": str, "count": int, "seed": int|null, "out": dir}
  stdout, one per job:  {"id": str, "ok": true, "dir": dir, "seeds": [int]} or
                        {"id": str, "ok": false, "error": msg}

Each job writes {out}/0.png ... {out}/{count-1}.png, 1024x1024, image i from seed + i.

Recipe from the spike (docs/spike-results.md, "Cover art spike"):
- bf16 weights from a local diffusers directory; nothing is fetched.
- The Qwen3 text encoder (~7.5 GiB) lives on the CPU between jobs. Each job moves it to the GPU,
  encodes the prompt once, and moves it back before rendering: with it resident the 1024x1024
  VAE decode runs out of memory. The per-job peak is the load peak the spike measured.
- MIOpen stays ON. Disabling cudnn (the YuE2 fix) silently corrupted three of four images here.

This file must stay importable without torch, so the pure helpers below can be unit tested
from the broker's own venv.
"""
from __future__ import annotations

import argparse
import os
import random
import sys
import time
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parents[1]))  # broker/, for runner_common
import runner_common  # noqa: E402 - standard library only

MAX_PROMPT_CHARS = 600
MIN_COUNT, MAX_COUNT = 1, 4
SIZE = 1024
STEPS = 4             # the model is step-distilled; guidance_scale is ignored

_log = runner_common.make_log("flux-runner")


def validate_job(job: object) -> dict:
    if not isinstance(job, dict):
        raise ValueError("job must be a JSON object")
    for field in ("prompt", "out"):
        if not isinstance(job.get(field), str) or not job[field].strip():
            raise ValueError(f"{field} must be a non-empty string")
    if len(job["prompt"]) > MAX_PROMPT_CHARS:
        raise ValueError(f"prompt must be at most {MAX_PROMPT_CHARS} characters")
    count = job.get("count")
    if type(count) is not int or not MIN_COUNT <= count <= MAX_COUNT:
        raise ValueError(f"count must be an integer from {MIN_COUNT} to {MAX_COUNT}")
    seed = job.get("seed")
    if seed is not None and (type(seed) is not int or not 0 <= seed < 2**63):
        raise ValueError("seed must be an integer in [0, 2**63)")
    return job


def seeds_for(job: dict) -> list[int]:
    """One seed per image: the job's seed (or a random one) and the next count - 1 integers."""
    base = job["seed"] if job.get("seed") is not None else random.randrange(2**31)
    return [base + i for i in range(job["count"])]


# ---------------------------------------------------------------- GPU side (flux venv only)

def _encode(pipe, prompt: str):
    """Prompt embeddings, with the text encoder on the GPU only while it runs."""
    import torch

    pipe.text_encoder.to("cuda")
    try:
        with torch.no_grad():
            embeds, _ = pipe.encode_prompt(prompt, device="cuda")
    finally:
        pipe.text_encoder.to("cpu")
        torch.cuda.empty_cache()
    return embeds


def _render(pipe, job: dict) -> dict:
    import numpy as np
    import torch

    out = Path(job["out"])
    out.mkdir(parents=True, exist_ok=True)
    seeds = seeds_for(job)
    torch.cuda.reset_peak_memory_stats()
    start = time.perf_counter()
    embeds = _encode(pipe, job["prompt"].strip())
    encoded = time.perf_counter()
    times = []
    for i, seed in enumerate(seeds):
        t = time.perf_counter()
        image = pipe(prompt=None, prompt_embeds=embeds, height=SIZE, width=SIZE,
                     num_inference_steps=STEPS,
                     generator=torch.Generator(device="cuda").manual_seed(seed)).images[0]
        pixels = np.asarray(image, dtype=np.float32)
        if image.size != (SIZE, SIZE) or not np.isfinite(pixels).all() or pixels.std() < 1.0:
            raise RuntimeError(f"image {i} (seed {seed}) is blank, not finite or the wrong size")
        tmp = out / f".{i}.png.part"
        image.save(tmp, format="PNG")
        os.replace(tmp, out / f"{i}.png")
        times.append(time.perf_counter() - t)
    wall = time.perf_counter() - start
    vram = torch.cuda.max_memory_allocated() / 2**30
    _log(f"job {job.get('id')}: {len(seeds)} images in {wall:.1f}s (encode "
         f"{encoded - start:.1f}s, per image {', '.join(f'{x:.1f}' for x in times)}), seeds "
         f"{seeds}, peak VRAM allocated {vram:.2f} GiB")
    return {"ok": True, "dir": str(out), "seeds": seeds, "wall_s": round(wall, 1),
            "peak_vram_gib": round(vram, 2)}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--weights", default="/data/mucelent/cache/flux2-klein-4b")
    args = p.parse_args()

    reply = runner_common.reserve_stdout()      # diffusers warns on stdout; keep it off

    import torch
    from diffusers import Flux2KleinPipeline

    if not torch.cuda.is_available():
        _log("no GPU visible to torch")
        sys.exit(2)
    torch.backends.cudnn.enabled = True         # MIOpen on: see the module docstring
    start = time.perf_counter()
    pipe = Flux2KleinPipeline.from_pretrained(args.weights, dtype=torch.bfloat16).to("cuda")
    pipe.text_encoder.to("cpu")                 # back on the GPU only while a prompt encodes
    torch.cuda.empty_cache()
    if pipe._execution_device.type != "cuda":
        _log(f"pipeline would run on {pipe._execution_device}, not the GPU")
        sys.exit(2)
    _log(f"loaded {args.weights} on {torch.cuda.get_device_name(0)} in "
         f"{time.perf_counter() - start:.1f}s")
    reply({"ready": True})

    runner_common.serve(reply, lambda job: _render(pipe, validate_job(job)), _log)


if __name__ == "__main__":
    main()
