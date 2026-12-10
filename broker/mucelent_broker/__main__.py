from __future__ import annotations

import argparse
import os

import uvicorn

from .app import create_app, default_work_dir
from .backends.text import TextBackend
from .fake import FakeBackend

KINDS = ("lyrics", "song", "instrumental")


def main() -> None:
    p = argparse.ArgumentParser(prog="mucelent-broker")
    p.add_argument("--fake", action="store_true", help="use fake backends for every kind")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8300)
    args = p.parse_args()
    if args.fake:
        backends = {k: FakeBackend(k) for k in KINDS}
    else:  # song and instrumental arrive with Tasks 9 and 10
        backends = {"lyrics": TextBackend(**({"model": m} if (m := os.environ.get("MUCELENT_TEXT_MODEL")) else {}))}
    uvicorn.run(create_app(backends, default_work_dir()), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
