"""YuE2 song runner: a long-lived process inside the YuE2 venv.

Protocol (one JSON object per line):
  stdout, once loaded:  {"ready": true}
  stdin, one per job:   {"id": str, "style": str, "lyrics": str, "seconds": int, "seed": int|null, "out": path}
  stdout, one per job:  {"id": str, "ok": true, "wav": path} or {"id": str, "ok": false, "error": msg}

Everything else (library prints, progress, logs) goes to stderr: file descriptor 1 is
pointed at stderr before any library is imported, and the protocol writes to a private
duplicate of the original stdout. EOF on stdin means "exit now".

This file must stay importable without torch, so the pure helpers below can be unit tested
from the broker's own venv.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
import time

OUT_RATE = 44_100
MODEL_RATE = 48_000          # YuE2-Vae output rate
TOKENS_PER_SECOND = 25       # one semantic token per VAE latent frame: 48000 / 1920
MIN_FILL = 0.85              # never end the song before this share of the requested length
PEAK_CEILING = 0.98          # scale down instead of hard-clipping at 16-bit
FADE_S = 2.0                 # fade applied when the length cap cuts the song

# Lowercase section names from the lyrics backend -> the spelling in YuE2's own examples.
SECTION_NAMES = {
    "intro": "Intro",
    "verse": "Verse",
    "prechorus": "Pre-Chorus",
    "chorus": "Chorus",
    "interlude": "Interlude",
    "bridge": "Bridge",
    "outro": "Outro",
}
_TAG_LINE = re.compile(r"^\s*\[\s*([^\]]+?)\s*\]\s*$")


def _section_name(raw: str) -> str:
    key = re.sub(r"[\s_\-]+", "", raw.lower())
    key = re.sub(r"\d+$", "", key)            # "verse 2" -> "verse"
    if key in SECTION_NAMES:
        return SECTION_NAMES[key]
    return " ".join(w.capitalize() for w in re.split(r"[\s_]+", raw.strip()))


def to_yue2_lyrics(lyrics: str) -> str:
    """Rewrite section tags as YuE2 spells them and keep one blank line between sections."""
    sections: list[list[str]] = []
    for line in lyrics.replace("\r\n", "\n").split("\n"):
        tag = _TAG_LINE.match(line)
        if tag:
            sections.append([f"[{_section_name(tag.group(1))}]"])
        elif line.strip():
            if not sections:
                sections.append(["[Verse]"])
            sections[-1].append(line.strip())
    return "\n\n".join("\n".join(s) for s in sections)


def token_budget(seconds: int) -> dict:
    """Semantic sampling overrides that make the song land near `seconds`."""
    max_tokens = int(seconds * TOKENS_PER_SECOND)
    return {"max_tokens": max_tokens, "min_tokens": int(max_tokens * MIN_FILL)}


def validate_job(job: object) -> dict:
    if not isinstance(job, dict):
        raise ValueError("job must be a JSON object")
    for field in ("style", "lyrics", "out"):
        if not isinstance(job.get(field), str) or not job[field].strip():
            raise ValueError(f"{field} must be a non-empty string")
    seconds = job.get("seconds")
    if type(seconds) is not int or not 10 <= seconds <= 300:
        raise ValueError("seconds must be an integer from 10 to 300")
    seed = job.get("seed")
    if seed is not None and (type(seed) is not int or not 0 <= seed < 2**63):
        raise ValueError("seed must be an integer in [0, 2**63)")
    return job


# ---------------------------------------------------------------- GPU side (YuE2 venv only)

def _log(msg: str) -> None:
    print(f"[yue2-runner] {msg}", file=sys.stderr, flush=True)


def _to_output(audio, truncated: bool):
    """48 kHz float [N, 2] -> 44.1 kHz float [M, 2] under PEAK_CEILING, faded if the cap cut it."""
    import numpy as np
    from scipy.signal import resample_poly

    out = resample_poly(audio.astype(np.float64), OUT_RATE // 300, MODEL_RATE // 300, axis=0)
    if truncated:
        n = min(len(out), int(FADE_S * OUT_RATE))
        out[len(out) - n:] *= np.linspace(1.0, 0.0, n)[:, None]
    peak = float(np.abs(out).max(initial=0.0))
    if peak > PEAK_CEILING:                  # resampling can overshoot the decoder's clamp
        out *= PEAK_CEILING / peak
    return out.astype(np.float32)


def _render(pipe, job: dict) -> dict:
    import soundfile as sf
    import torch

    seed = job["seed"] if job.get("seed") is not None else random.randrange(2**31)
    lyrics = to_yue2_lyrics(job["lyrics"])
    torch.cuda.reset_peak_memory_stats()
    start = time.perf_counter()
    song = pipe(style=job["style"].strip(), lyrics=lyrics, cot="full", seed=seed,
                semantic_sampling=token_budget(job["seconds"]))
    wall = time.perf_counter() - start
    cut = song.truncated["semantic"]
    audio = _to_output(song.audio, cut)
    out = job["out"]
    tmp = f"{out}.part.wav"
    sf.write(tmp, audio, OUT_RATE, subtype="PCM_16")
    os.replace(tmp, out)
    peak = torch.cuda.max_memory_allocated() / 2**30
    _log(f"job {job.get('id')}: {len(audio) / OUT_RATE:.1f}s audio in {wall:.1f}s, "
         f"seed {seed}, length-capped {cut}, peak VRAM allocated {peak:.2f} GiB, timing {song.timing}")
    return {"ok": True, "wav": out, "seed": seed, "audio_s": round(len(audio) / OUT_RATE, 2),
            "wall_s": round(wall, 1), "peak_vram_gib": round(peak, 2)}


def _cache_identity_checks(cache_file: str) -> None:
    """Remember upstream's weight hashing per (file, size, mtime) so reloads skip ~35 s of sha256.

    The first load of each weight file still runs upstream's full integrity check; the result
    is reused only while the file's size and mtime are unchanged.
    """
    from pathlib import Path

    import yue2.pipeline as pipeline

    original = pipeline.model_identity

    def stamp(path: Path) -> list:
        files = sorted(path.glob("*.safetensors")) + [path / "config.json", path / "weights_manifest.json"]
        return [[str(f.resolve()), f.stat().st_size, f.stat().st_mtime_ns] for f in files if f.exists()]

    def cached(path, verify=True):
        path = Path(path)
        try:
            store = json.loads(Path(cache_file).read_text())
        except (OSError, ValueError):
            store = {}
        key, mark = str(path.resolve()), stamp(path)
        hit = store.get(key)
        if hit and hit.get("stamp") == mark and hit.get("verified", False) >= bool(verify):
            return hit["identity"]
        result = original(path, verify)
        store[key] = {"stamp": mark, "verified": bool(verify), "identity": result}
        Path(cache_file).parent.mkdir(parents=True, exist_ok=True)
        tmp = f"{cache_file}.{os.getpid()}.tmp"
        Path(tmp).write_text(json.dumps(store))
        os.replace(tmp, cache_file)
        return result

    pipeline.model_identity = cached


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--model", default="m-a-p/YuE2-3B")
    p.add_argument("--vae", default="m-a-p/YuE2-Vae")
    p.add_argument("--identity-cache",
                   default=os.environ.get("MUCELENT_YUE2_IDENTITY_CACHE", "/data/mucelent/cache/yue2-identity.json"))
    args = p.parse_args()

    proto = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)                              # stray prints from libraries land on stderr
    sys.stdout = sys.stderr

    def reply(obj: dict) -> None:
        proto.write(json.dumps(obj) + "\n")
        proto.flush()

    import torch
    from yue2 import YuE2Pipeline

    # ROCm: MIOpen spends ~40-110 s searching conv kernels for the VAE on a cold run and
    # still runs ~4 s warm; PyTorch's own conv path decodes the same audio bit-for-bit in
    # under 1 s. Nothing else in YuE2 uses convolutions. See docs/rocm-notes.md.
    torch.backends.cudnn.enabled = False
    _cache_identity_checks(args.identity_cache)
    if not torch.cuda.is_available():
        _log("no GPU visible to torch")
        sys.exit(2)
    start = time.perf_counter()
    pipe = YuE2Pipeline.from_pretrained(args.model, vae=args.vae, device="cuda",
                                        local_files_only=True)
    pipe._load_model()                         # put the weights on the GPU now, not on job 1
    _log(f"loaded {args.model} on {torch.cuda.get_device_name(0)} in {time.perf_counter() - start:.1f}s")
    reply({"ready": True})

    for line in sys.stdin:
        if not line.strip():
            continue
        job_id = None
        try:
            job = json.loads(line)
            job_id = job.get("id") if isinstance(job, dict) else None
            result = _render(pipe, validate_job(job))
        except Exception as exc:  # one bad job must not take the runner down
            _log(f"job {job_id} failed: {exc!r}")
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:500]}
        reply({"id": job_id, **result})
    _log("stdin closed, exiting")


if __name__ == "__main__":
    main()
