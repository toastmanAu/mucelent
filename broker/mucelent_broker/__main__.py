from __future__ import annotations

import argparse
import os

import uvicorn

from .app import create_app, default_work_dir
from .backends.sa3 import Sa3Backend
from .backends.text import TextBackend
from .backends.yue2 import Yue2Backend
from .fake import FakeBackend

KINDS = ("lyrics", "song", "instrumental")


def real_backends() -> dict:
    """GPU backends. Overrides: MUCELENT_TEXT_MODEL, MUCELENT_YUE2_MODEL (id or local path),
    MUCELENT_SA3_WEIGHTS (local Stable Audio 3 weights dir), MUCELENT_VENV_ROOT."""
    text_model = os.environ.get("MUCELENT_TEXT_MODEL")
    return {
        "lyrics": TextBackend(**({"model": text_model} if text_model else {})),
        "song": Yue2Backend(),  # reads MUCELENT_YUE2_MODEL and MUCELENT_VENV_ROOT itself
        "instrumental": Sa3Backend(),  # reads MUCELENT_SA3_WEIGHTS and MUCELENT_VENV_ROOT itself
    }


def main() -> None:
    p = argparse.ArgumentParser(prog="mucelent-broker")
    p.add_argument("--fake", action="store_true", help="use fake backends for every kind")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8300)
    args = p.parse_args()
    if args.fake:
        backends = {k: FakeBackend(k) for k in KINDS}
    else:
        backends = real_backends()
    uvicorn.run(create_app(backends, default_work_dir()), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
