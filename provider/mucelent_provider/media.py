"""Turn a rendered WAV into a short preview and a full-quality Opus file.

Both are Opus in an Ogg container, which Chrome, Firefox and Safari 17+ play.
"""
import subprocess
from pathlib import Path

_FFMPEG = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y"]
_FADE_SECONDS = 2


class MediaError(Exception):
    """ffmpeg or ffprobe failed; the message is its stderr."""


def _run(cmd: list[str]) -> str:
    try:
        proc = subprocess.run(cmd, check=False, capture_output=True, text=True)
    except OSError as exc:
        raise MediaError(str(exc)) from exc
    if proc.returncode != 0:
        raise MediaError(proc.stderr.strip() or f"{cmd[0]} exited {proc.returncode}")
    return proc.stdout


def _require_file(path: Path) -> None:
    if not path.is_file():
        raise MediaError(f"input file not found: {path}")


def _duration(path: Path) -> float:
    out = _run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=nw=1:nk=1", str(path)])
    try:
        return float(out.strip())
    except ValueError as exc:
        raise MediaError(f"cannot read duration of {path}") from exc


def make_preview(wav: Path, out: Path, seconds: int = 30) -> Path:
    """Mono 48 kbps Opus of the first `seconds`, with a 2 s fade-out at its end."""
    _require_file(wav)
    length = min(float(seconds), _duration(wav))
    fade_start = max(0.0, length - _FADE_SECONDS)
    out.parent.mkdir(parents=True, exist_ok=True)
    _run([*_FFMPEG, "-i", str(wav), "-t", f"{length:.3f}",
          "-af", f"afade=t=out:st={fade_start:.3f}:d={_FADE_SECONDS}",
          "-ac", "1", "-c:a", "libopus", "-b:a", "48k", str(out)])
    return out


def encode_full(wav: Path, out: Path) -> Path:
    """Stereo 160 kbps Opus of the whole song."""
    _require_file(wav)
    out.parent.mkdir(parents=True, exist_ok=True)
    _run([*_FFMPEG, "-i", str(wav), "-ac", "2", "-c:a", "libopus",
          "-b:a", "160k", str(out)])
    return out
