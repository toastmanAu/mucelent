import threading
import time
from pathlib import Path


class Recorder:
    """Shared across fakes: ordered call log plus max observed concurrency."""

    def __init__(self):
        self.calls: list[str] = []
        self._lock = threading.Lock()
        self._active = 0
        self.max_active = 0

    def log(self, entry: str) -> None:
        with self._lock:
            self.calls.append(entry)

    def enter(self) -> None:
        with self._lock:
            self._active += 1
            self.max_active = max(self.max_active, self._active)

    def leave(self) -> None:
        with self._lock:
            self._active -= 1


class RecBackend:
    def __init__(self, kind: str, rec: Recorder, typical_s: int = 1,
                 delay: float = 0.0, fail_run: bool = False, load_failures: int = 0):
        self.kind = kind
        self.rec = rec
        self.typical_s = typical_s
        self.delay = delay
        self.fail_run = fail_run
        self.load_failures = load_failures

    def load(self) -> None:
        self.rec.log(f"{self.kind}.load")
        if self.load_failures > 0:
            self.load_failures -= 1
            raise RuntimeError("load boom")

    def unload(self) -> None:
        self.rec.log(f"{self.kind}.unload")

    def run(self, params: dict, out_dir: Path) -> Path:
        self.rec.enter()
        try:
            self.rec.log(f"{self.kind}.run")
            time.sleep(self.delay)
            if self.fail_run:
                raise RuntimeError("x" * 600)
            out = out_dir / "out.bin"
            out.write_bytes(b"ok")
            return out
        finally:
            self.rec.leave()
