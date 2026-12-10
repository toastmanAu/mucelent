"""Stand-in for a GPU runner (yue2_runner/run.py, sa3_runner/run.py): same stdin/stdout protocol, no GPU.

STUB_MODE selects the behaviour:
  ok           ready, then a 1 s 44.1 kHz stereo sine WAV per job
  fail         ready, then {"ok": false} per job
  die          ready, then exit while the job is running
  hang         ready, then never answer; ignores SIGTERM and stdin EOF
  noready      never send ready
  noise        print junk on stdout before ready, and a stale result before the real one
STUB_JOBS, if set, is a file each received job is appended to as one JSON line.
"""
import json
import math
import os
import signal
import struct
import sys
import time
import wave

mode = os.environ.get("STUB_MODE", "ok")


def reply(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def write_wav(path):
    rate, n = 44100, 44100
    frames = b"".join(struct.pack("<hh", s, s) for s in
                      (int(8000 * math.sin(2 * math.pi * 440 * i / rate)) for i in range(n)))
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(frames)


if mode == "hang":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "noready":
    time.sleep(3600)
if mode == "noise":
    print("loading weights...")
    reply({"id": "stale", "ok": True, "wav": "/nonexistent"})
reply({"ready": True})

for line in sys.stdin:
    job = json.loads(line)
    if os.environ.get("STUB_JOBS"):
        with open(os.environ["STUB_JOBS"], "a") as f:
            f.write(json.dumps(job) + "\n")
    if mode == "die":
        os._exit(3)
    if mode == "hang":
        while True:
            time.sleep(1)
    if mode == "fail":
        reply({"id": job["id"], "ok": False, "error": "CUDA out of memory"})
        continue
    if mode == "noise":
        reply({"id": "older-job", "ok": True, "wav": "/nonexistent"})
    write_wav(job["out"])
    reply({"id": job["id"], "ok": True, "wav": job["out"]})

if mode == "hang":
    while True:
        time.sleep(1)
