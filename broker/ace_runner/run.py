"""ACE Music V1 Flash song runner: a long-lived process inside ACE's own venv (/data/ace-music/.venv).

Protocol (one JSON object per line):
  stdout, once loaded:  {"ready": true}
  stdin, one per job:   {"id": str, "style": str, "lyrics": str, "seconds": int, "seed": int|null, "out": path}
  stdout, one per job:  {"id": str, "ok": true, "wav": path} or {"id": str, "ok": false, "error": msg}

ACE runs its language model (vLLM) and its DiT + decoder as child processes of this one. They
stay in this process's group, so the broker's group kill on unload ends them with it. The
generation options mirror open-palette's studio/ace_worker.py in Direct mode (no score stage).

Licence: ACE Music v1 Flash Community License. Products others use must show "ACE Music" linked
to https://acemusic.ai where music is made or played (the web app does).

This file must stay importable without ACE or torch, so the pure helpers below can be unit tested
from the broker's own venv.
"""
from __future__ import annotations

import argparse
import contextlib
import os
import secrets
import shutil
import sys
import time
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parents[1]))  # broker/, for runner_common
import runner_common  # noqa: E402 - standard library only

MIN_SECONDS, MAX_SECONDS = 10, 300
DEFAULT_LOGS = "~/.local/share/mucelent/broker/ace-logs"


def validate_job(job: object) -> dict:
    if not isinstance(job, dict):
        raise ValueError("job must be a JSON object")
    for field in ("style", "lyrics", "out"):
        if not isinstance(job.get(field), str) or not job[field].strip():
            raise ValueError(f"{field} must be a non-empty string")
    seconds = job.get("seconds")
    if type(seconds) is not int or not MIN_SECONDS <= seconds <= MAX_SECONDS:
        raise ValueError(f"seconds must be an integer from {MIN_SECONDS} to {MAX_SECONDS}")
    seed = job.get("seed")
    if seed is not None and (type(seed) is not int or not 0 <= seed < 2**32):
        raise ValueError("seed must be an integer in [0, 2**32)")
    return job


def build_options(job: dict) -> dict:
    """ACE's option dict for one song, as the studio's ace_worker builds it in Direct mode."""
    seed = job["seed"] if job.get("seed") is not None else secrets.randbelow(2**32)
    return {
        "caption": job["style"].strip(),
        "lyrics": runner_common.tag_sections(job["lyrics"]),
        "seed": seed,
        "duration": float(job["seconds"]),
        "abc": False,          # Direct: no melody/chord score first (ACE's best-sounding mode)
        "music": True,
        "cfg_scale": 1,
        "fixed_window": True,
        "streaming": True,
    }


# ---------------------------------------------------------------- GPU side (ACE venv only)

_log = runner_common.make_log("ace-runner")


def _load(models: Path, logs: Path):
    from acemusic.backend import add_model_arguments, worker_commands
    from acemusic.pipeline import Pipeline

    parser = argparse.ArgumentParser()
    add_model_arguments(parser)
    args = parser.parse_args(["--models", str(models), "--backend", "pytorch", "--lm-backend", "vllm"])
    return Pipeline(worker_commands(args), logs, quiet=True)


def _render(pipeline, job: dict) -> dict:
    from acemusic.audio_output import committed_pcm, write_wav
    from acemusic.options import validate_options
    from acemusic.session import Session

    options = build_options(job)
    out = Path(job["out"])
    sessions = out.parent / "ace-sessions"
    sessions.mkdir(parents=True, exist_ok=True)
    start = time.perf_counter()
    session = Session(sessions, validate_options(options))
    try:
        pipeline.run(session)
        if session.status != "complete":
            error = next((e.get("message", "") for e in reversed(session.events)
                          if e.get("event") == "error"), "")
            raise RuntimeError(f"generation {session.status}: {error}".rstrip(": "))
        audio = committed_pcm(session.pcm)
        if not len(audio):
            raise RuntimeError("ACE produced no audio")
        tmp = out.with_name(out.name + ".part.wav")
        try:
            write_wav(audio, tmp)
            os.replace(tmp, out)
        except BaseException:
            tmp.unlink(missing_ok=True)                         # never leave a half-written WAV
            raise
    finally:
        shutil.rmtree(session.directory, ignore_errors=True)  # holds a float copy of the song
        with contextlib.suppress(OSError):
            sessions.rmdir()                                    # only if no other session is in it
    wall = time.perf_counter() - start
    _log(f"job {job.get('id')}: {len(audio) / 48_000:.1f}s audio in {wall:.1f}s, seed {options['seed']}")
    return {"ok": True, "wav": str(out), "seed": options["seed"],
            "audio_s": round(len(audio) / 48_000, 2), "wall_s": round(wall, 1)}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--models", default="/data/ace-music/models")
    p.add_argument("--logs", default=os.environ.get("MUCELENT_ACE_LOGS", DEFAULT_LOGS))
    args = p.parse_args()

    reply = runner_common.reserve_stdout()      # stray prints from libraries land on stderr

    start = time.perf_counter()
    pipeline = _load(Path(args.models), Path(args.logs).expanduser())
    _log(f"ACE pipeline started in {time.perf_counter() - start:.1f}s (models {args.models})")
    reply({"ready": True})
    try:
        runner_common.serve(reply, lambda job: _render(pipeline, validate_job(job)), _log)
    finally:
        pipeline.close()


if __name__ == "__main__":
    main()
