"""Stand-in for a GPU runner (yue2_runner, sa3_runner, flux_runner): same stdin/stdout protocol, no GPU.

A job with a "count" field is a cover job: the stub writes count 1024x1024 PNGs into the job's
"out" directory and replies {"dir": out}; any other job gets a WAV and {"wav": out}.

STUB_MODE selects the behaviour:
  ok           ready, then a 1 s 44.1 kHz stereo sine WAV per job
  fail         ready, then {"ok": false} per job
  die          ready, then exit while the job is running
  hang         ready, then never answer; ignores SIGTERM and stdin EOF
  noready      never send ready
  noise        print junk on stdout before ready, and a stale result before the real one
  missing      (cover) write all but the last image, report success
  extra        (cover) also leave a stray file in the directory
  small        (cover) write 512x512 images
  elsewhere    (cover) report a directory other than the job's "out"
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
import zlib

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


def write_png(path, size):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    raw = (b"\x00" + b"\x30\x60\x90" * size) * size
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 1)) + chunk(b"IEND", b""))


def write_cover(job):
    out = job["out"]
    os.makedirs(out, exist_ok=True)
    count = job["count"] - (1 if mode == "missing" else 0)
    for i in range(count):
        write_png(os.path.join(out, f"{i}.png"), 512 if mode == "small" else 1024)
    if mode == "extra":
        with open(os.path.join(out, "stray.part"), "w") as f:
            f.write("x")
    return out + "-other" if mode == "elsewhere" else out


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
    if "count" in job:
        reply({"id": job["id"], "ok": True, "dir": write_cover(job)})
        continue
    write_wav(job["out"])
    reply({"id": job["id"], "ok": True, "wav": job["out"]})

if mode == "hang":
    while True:
        time.sleep(1)
