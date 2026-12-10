"""Fake backend for --fake runs and local development."""
from __future__ import annotations

import time
from pathlib import Path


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
        time.sleep(self._delay_s)
        out = out_dir / f"{self.kind}.txt"
        out.write_text(f"fake {self.kind} output\n")
        return out
