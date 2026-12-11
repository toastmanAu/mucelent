"""Free GPU memory, read from the amdgpu driver's sysfs counters.

Used by the queue before it loads a model, so it can wait when another program holds the GPU
instead of failing a paid job on a load that cannot fit. Returns None wherever the counters are
missing (other drivers, no GPU); the queue then skips the check.
"""
from __future__ import annotations

from pathlib import Path

DRM_ROOT = Path("/sys/class/drm")
GIB = 2**30


def free_vram_bytes(root: Path = DRM_ROOT) -> int | None:
    """Free VRAM on the card with the most memory, or None if no card reports it."""
    best: tuple[int, int] | None = None  # (total, free)
    try:
        cards = sorted(root.glob("card*/device"))
    except OSError:
        return None
    for dev in cards:
        try:
            total = int((dev / "mem_info_vram_total").read_text())
            used = int((dev / "mem_info_vram_used").read_text())
        except (OSError, ValueError):
            continue
        if best is None or total > best[0]:
            best = (total, max(total - used, 0))
    return None if best is None else best[1]
