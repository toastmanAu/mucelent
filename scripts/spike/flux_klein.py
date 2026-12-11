#!/usr/bin/env python3
"""Cover art spike: FLUX.2 klein 4B on this GPU (ROCm).

Loads Flux2KleinPipeline on the GPU, renders four 1024x1024 images from one prompt with four
seeds at four steps, saves them as PNGs in OUT_DIR, and prints the load time, the seconds per
image, torch's peak allocation and the device-level VRAM peak (sampled from
/sys/class/drm/card*/device/mem_info_vram_used, which counts every process on the card).

Run it with the flux venv after checking the broker's queue is empty
(curl -s http://127.0.0.1:8300/eta shows "queued":{}):

    /data/mucelent/venvs/flux/bin/python scripts/spike/flux_klein.py OUT_DIR \
        [--text-encoder-off-gpu] [--no-miopen]

--text-encoder-off-gpu encodes the prompt once, then moves the Qwen3 text encoder (~7.5 GiB) to
the CPU before rendering, so the four renders run with only the transformer and VAE on the GPU.
Without it everything stays on the GPU (~15.6 GiB of weights) and the 1024x1024 VAE decode asks
for one more 2.25 GiB block.

--no-miopen sets torch.backends.cudnn.enabled = False, so the VAE's convolutions use PyTorch's
own kernels instead of MIOpen's (docs/rocm-notes.md, YuE2 item 2). It is here only to show why
not to use it: in the spike it silently corrupted three of four images (docs/spike-results.md,
"Cover art spike"). With MIOpen, the first decode with a cold ~/.cache/miopen takes minutes.

The blank-frame check below catches NaN and flat frames only; look at the PNGs.

Weights: $MUCELENT_FLUX_WEIGHTS (default /data/mucelent/cache/flux2-klein-4b).
"""
from __future__ import annotations

import argparse
import glob
import os
import sys
import threading
import time
from pathlib import Path

import numpy as np
import torch
from diffusers import Flux2KleinPipeline

WEIGHTS = os.environ.get("MUCELENT_FLUX_WEIGHTS", "/data/mucelent/cache/flux2-klein-4b")
PROMPT = ("Album cover art: a lone lighthouse on a cliff at night, glowing aurora over a calm sea, "
          "painterly, rich teal and violet colours, no text")
SEEDS = (1, 2, 3, 4)
SIZE = 1024
STEPS = 4
GIB = 1024 ** 3


class VramSampler:
    """Samples the card's used VRAM (all processes) every 50 ms and keeps the peak."""

    def __init__(self) -> None:
        files = glob.glob("/sys/class/drm/card*/device/mem_info_vram_used")
        if not files:
            raise SystemExit("no /sys/class/drm/card*/device/mem_info_vram_used")
        # The discrete card is the one with the most VRAM in use or, at rest, the largest total.
        self._file = max(files, key=lambda f: int(Path(f.replace("_used", "_total")).read_text()))
        self.baseline = self.read()
        self.peak = self.baseline
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def read(self) -> int:
        return int(Path(self._file).read_text())

    def _run(self) -> None:
        while not self._stop.is_set():
            self.peak = max(self.peak, self.read())
            time.sleep(0.05)

    def __enter__(self) -> "VramSampler":
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._stop.set()
        self._thread.join()


def load(encoder_off_gpu: bool) -> tuple[Flux2KleinPipeline, dict]:
    """Loads the pipeline on the GPU; returns it and the prompt arguments for each render."""
    pipe = Flux2KleinPipeline.from_pretrained(WEIGHTS, dtype=torch.bfloat16).to("cuda")
    if not encoder_off_gpu:
        return pipe, {"prompt": PROMPT}
    with torch.no_grad():
        embeds, _ = pipe.encode_prompt(PROMPT, device="cuda")
    pipe.text_encoder.to("cpu")
    torch.cuda.empty_cache()
    return pipe, {"prompt": None, "prompt_embeds": embeds}


def main(out_dir: Path, encoder_off_gpu: bool, no_miopen: bool) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    if no_miopen:
        torch.backends.cudnn.enabled = False
    with VramSampler() as vram:
        print(f"device: {torch.cuda.get_device_name(0)}; card VRAM in use before load: "
              f"{vram.baseline / GIB:.2f} GiB; text encoder off GPU: {encoder_off_gpu}; "
              f"MIOpen: {not no_miopen}")
        t0 = time.perf_counter()
        pipe, prompt_kwargs = load(encoder_off_gpu)
        torch.cuda.synchronize()
        load_s = time.perf_counter() - t0
        load_peak = torch.cuda.max_memory_allocated()
        load_device_peak = vram.peak
        torch.cuda.reset_peak_memory_stats()
        print(f"load: {load_s:.1f} s; torch peak during load {load_peak / GIB:.2f} GiB")

        times = []
        for seed in SEEDS:
            t = time.perf_counter()
            image = pipe(
                **prompt_kwargs,
                height=SIZE,
                width=SIZE,
                num_inference_steps=STEPS,
                generator=torch.Generator(device="cuda").manual_seed(seed),
            ).images[0]
            torch.cuda.synchronize()
            dt = time.perf_counter() - t
            times.append(dt)
            pixels = np.asarray(image, dtype=np.float32)
            path = out_dir / f"seed{seed}.png"
            image.save(path)
            print(f"seed {seed}: {dt:.2f} s, {image.size[0]}x{image.size[1]}, "
                  f"pixel mean {pixels.mean():.1f} std {pixels.std():.1f} -> {path}")
            if not np.isfinite(pixels).all() or pixels.std() < 1.0:
                print(f"seed {seed}: image is blank or not finite", file=sys.stderr)
                return 1

    print(f"seconds per image: first {times[0]:.2f}, mean of the rest "
          f"{sum(times[1:]) / len(times[1:]):.2f}, mean of all {sum(times) / len(times):.2f}")
    print(f"torch max_memory_allocated: load {load_peak / GIB:.2f} GiB, renders "
          f"{torch.cuda.max_memory_allocated() / GIB:.2f} GiB; renders max_memory_reserved "
          f"{torch.cuda.max_memory_reserved() / GIB:.2f} GiB")
    print(f"device VRAM peak (all processes): load {load_device_peak / GIB:.2f} GiB, overall "
          f"{vram.peak / GIB:.2f} GiB (baseline {vram.baseline / GIB:.2f} GiB, delta "
          f"{(vram.peak - vram.baseline) / GIB:.2f} GiB)")
    return 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="FLUX.2 klein 4B spike: four 1024x1024 renders")
    ap.add_argument("out_dir", type=Path)
    ap.add_argument("--text-encoder-off-gpu", action="store_true")
    ap.add_argument("--no-miopen", action="store_true")
    a = ap.parse_args()
    sys.exit(main(a.out_dir, a.text_encoder_off_gpu, a.no_miopen))
