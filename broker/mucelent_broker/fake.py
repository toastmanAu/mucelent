"""Fake backend for --fake runs and local development."""
from __future__ import annotations

import json
import struct
import time
import zlib
from pathlib import Path

from .backends.flux import RESULT_DIR, validate_params
from .backends.text import validate_style

FAKE_LYRICS = "[verse]\nfake words for a fake song\n\n[chorus]\nfake chorus sung out loud\n"
FAKE_STYLE = "fake pop, bright, upbeat, clean vocal"

FAKE_PNG_SIZE = 16


def png_bytes(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    """A valid 8-bit RGB PNG filled with one colour (standard library only)."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    raw = (b"\x00" + bytes(rgb) * width) * height  # filter byte 0 per row
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw))
            + chunk(b"IEND", b""))


class FakeBackend:
    def __init__(self, kind: str, typical_s: int = 2, delay_s: float = 0.5):
        self.kind = kind
        self.typical_s = typical_s
        self._delay_s = delay_s

    def load(self) -> None:
        pass

    def unload(self) -> None:
        pass

    def run(self, params: dict, out_dir: Path) -> Path:
        if self.kind == "cover":
            return self._cover(params, out_dir)
        if self.kind == "lyrics":
            return self._lyrics(params, out_dir)
        time.sleep(self._delay_s)
        out = out_dir / f"{self.kind}.txt"
        out.write_text(f"fake {self.kind} output\n")
        return out

    def _cover(self, params: dict, out_dir: Path) -> Path:
        """Like the real cover job: a directory of 0.png ... {count-1}.png, but tiny."""
        count = validate_params(params)["count"]
        time.sleep(self._delay_s)
        out = out_dir / RESULT_DIR
        out.mkdir(parents=True, exist_ok=True)
        for i in range(count):
            shade = 40 + 50 * i
            (out / f"{i}.png").write_bytes(png_bytes(FAKE_PNG_SIZE, FAKE_PNG_SIZE, (shade, 80, 200 - shade)))
        return out

    def _lyrics(self, params: dict, out_dir: Path) -> Path:
        """Like the real lyrics job: result.json, echoing a listener-chosen style verbatim."""
        style = validate_style(params)
        time.sleep(self._delay_s)
        instrumental = params.get("kind") == "instrumental"
        out = Path(out_dir) / "result.json"
        out.write_text(json.dumps({"style": style or FAKE_STYLE, "lyrics": "" if instrumental else FAKE_LYRICS}))
        return out
