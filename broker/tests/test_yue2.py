import importlib.util
import json
import math
import os
import struct
import subprocess
import sys
import textwrap
import threading
import time
import wave
from pathlib import Path

import pytest

from mucelent_broker.backends import BackendError
from mucelent_broker.backends.yue2 import Yue2Backend

BROKER = Path(__file__).resolve().parents[1]
STUB = Path(__file__).with_name("stub_yue2_runner.py")
PARAMS = {"style": "indie folk, warm", "lyrics": "[verse]\nhello\n\n[chorus]\nsing", "seconds": 30, "seed": 7}


def stub(mode="ok", jobs=None, **kw):
    env = {"STUB_MODE": mode}
    if jobs:
        env["STUB_JOBS"] = str(jobs)
    kw.setdefault("ready_timeout_s", 10)
    kw.setdefault("grace_s", 1)
    return Yue2Backend(command=[sys.executable, "-u", str(STUB)], env=env, **kw)


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # a zombie still answers kill(0); it holds no memory, so treat it as gone
    stat = Path(f"/proc/{pid}/stat")
    return stat.exists() and stat.read_text().split(") ")[1][0] != "Z"


@pytest.fixture
def backend():
    made = []

    def make(*a, **kw):
        b = stub(*a, **kw)
        made.append(b)
        return b
    yield make
    for b in made:
        b.unload()


def wav_info(path):
    with wave.open(str(path)) as w:
        return w.getframerate(), w.getnchannels(), w.getnframes() / w.getframerate()


# ------------------------------------------------------------------ protocol

def test_runner_protocol(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    out = b.run(PARAMS, tmp_path)
    assert out.exists() and out.parent == tmp_path and out.suffix == ".wav"
    assert wav_info(out)[:2] == (44100, 2)
    sent = json.loads(jobs.read_text())
    assert sent["style"] == PARAMS["style"] and sent["lyrics"] == PARAMS["lyrics"]
    assert sent["seconds"] == 30 and sent["seed"] == 7 and sent["out"] == str(out)


def test_runner_serves_several_jobs_on_one_process(backend, tmp_path):
    b = backend()
    b.load()
    pid = b.pid
    for i in range(3):
        d = tmp_path / str(i)
        d.mkdir()
        assert b.run(PARAMS, d).exists()
    assert b.pid == pid


def test_seconds_defaults_to_90_and_seed_is_optional(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    b.run({"style": "pop", "lyrics": "[verse]\nla"}, tmp_path)
    sent = json.loads(jobs.read_text())
    assert sent["seconds"] == 90 and sent["seed"] is None


def test_stdout_noise_and_stale_results_are_skipped(backend, tmp_path):
    b = backend("noise")
    b.load()
    assert b.run(PARAMS, tmp_path).exists()


def test_runner_error_becomes_backend_error_and_process_survives(backend, tmp_path):
    b = backend("fail")
    b.load()
    pid = b.pid
    with pytest.raises(BackendError, match="out of memory"):
        b.run(PARAMS, tmp_path)
    assert alive(pid)


@pytest.mark.parametrize("bad", [
    {"lyrics": "x"},
    {"style": "", "lyrics": "x"},
    {"style": "pop", "lyrics": "   "},
    {"style": "pop", "lyrics": "x", "seconds": 5},
    {"style": "pop", "lyrics": "x", "seconds": "90"},
    {"style": "pop", "lyrics": "x", "seconds": True},
    {"style": "pop", "lyrics": "x", "seed": -1},
    {"style": "pop", "lyrics": "x", "seed": 1.5},
])
def test_bad_params_rejected_before_the_runner(backend, tmp_path, bad):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    with pytest.raises(BackendError):
        b.run(bad, tmp_path)
    assert not jobs.exists()


def test_run_without_load_raises(tmp_path):
    with pytest.raises(BackendError, match="not loaded"):
        stub().run(PARAMS, tmp_path)


# ------------------------------------------------------------------ lifecycle

def test_unload_kills_process(backend):
    b = backend()
    b.load()
    pid = b.pid
    assert alive(pid)
    b.unload()
    assert not alive(pid)
    assert b.pid is None


def test_unload_kills_a_runner_that_ignores_eof_and_sigterm(backend, tmp_path):
    b = backend("hang", run_timeout_s=0.5)
    b.load()
    pid = b.pid
    start = time.monotonic()
    b.unload()
    assert not alive(pid)
    assert time.monotonic() - start < 10


def test_unload_is_idempotent_and_safe_before_load(backend):
    b = backend()
    b.unload()
    b.load()
    b.unload()
    b.unload()


def test_unload_mid_job_does_not_wait_for_the_job(backend, tmp_path):
    grace = 1.0
    b = backend("hang", jobs=tmp_path / "jobs.jsonl", grace_s=grace, run_timeout_s=60)
    b.load()
    pid = b.pid
    outcome = {}

    def job():
        try:
            outcome["result"] = b.run(PARAMS, tmp_path)
        except BaseException as exc:  # noqa: BLE001 - recorded for the assertion below
            outcome["error"] = exc

    worker = threading.Thread(target=job)
    worker.start()
    deadline = time.monotonic() + 5
    while not (tmp_path / "jobs.jsonl").exists() and time.monotonic() < deadline:
        time.sleep(0.05)  # wait until the job is really in flight (stub logs it on receipt)
    start = time.monotonic()
    b.unload()
    took = time.monotonic() - start
    # EOF wait + SIGTERM wait are each `grace`; SIGKILL lands at once.
    assert took < 2 * grace + 1.5, f"unload took {took:.1f}s"
    assert not alive(pid)
    assert b.pid is None
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert isinstance(outcome.get("error"), BackendError), outcome


def test_runner_death_mid_job_raises_and_next_load_restarts(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend("die", jobs=jobs)
    b.load()
    first = b.pid
    with pytest.raises(BackendError, match="exited"):
        b.run(PARAMS, tmp_path)
    assert not alive(first)
    b.load()
    assert b.pid is not None and b.pid != first


def test_run_timeout_kills_runner_and_raises(backend, tmp_path):
    b = backend("hang", run_timeout_s=0.5)
    b.load()
    pid = b.pid
    with pytest.raises(BackendError, match="timed out"):
        b.run(PARAMS, tmp_path)
    assert not alive(pid)
    assert b.pid is None


def test_load_timeout_kills_runner_and_raises(backend):
    b = backend("noready", ready_timeout_s=0.5)
    with pytest.raises(BackendError, match="ready"):
        b.load()
    assert b.pid is None


def test_load_fails_fast_when_runner_cannot_start(tmp_path):
    b = Yue2Backend(command=[str(tmp_path / "no-such-python")], ready_timeout_s=5)
    with pytest.raises(BackendError):
        b.load()
    assert b.pid is None


def test_load_twice_keeps_one_process(backend):
    b = backend()
    b.load()
    pid = b.pid
    b.load()
    assert b.pid == pid


def test_run_timeout_scales_with_seconds():
    b = Yue2Backend(command=["x"])
    assert b.run_timeout(180) > b.run_timeout(90) > b.run_timeout(30) > 0


# ------------------------------------------------------------------ model selection

def test_default_command_uses_venv_python_and_official_model(monkeypatch):
    monkeypatch.delenv("MUCELENT_YUE2_MODEL", raising=False)
    b = Yue2Backend(venv="/v/yue2")
    assert b.command[0] == "/v/yue2/bin/python"
    assert b.command[-2:] == ["--model", "m-a-p/YuE2-3B"]
    assert Path(b.command[-3]).name == "run.py" and Path(b.command[-3]).exists()


def test_model_env_override_accepts_local_path(monkeypatch):
    monkeypatch.setenv("MUCELENT_YUE2_MODEL", "/data/hf-models/YuE2-RS-FTW-4.6B")
    assert Yue2Backend(venv="/v").command[-1] == "/data/hf-models/YuE2-RS-FTW-4.6B"
    assert Yue2Backend(venv="/v", model="m-a-p/YuE2-3B").command[-1] == "m-a-p/YuE2-3B"


def test_venv_defaults_to_mucelent_venv_root(monkeypatch):
    monkeypatch.setenv("MUCELENT_VENV_ROOT", "/somewhere")
    assert Yue2Backend().command[0] == "/somewhere/yue2/bin/python"


def test_broker_main_wires_song_kind(monkeypatch):
    from mucelent_broker.__main__ import real_backends
    monkeypatch.setenv("MUCELENT_YUE2_MODEL", "/data/hf-models/YuE2-RS-FTW-4.6B")
    backends = real_backends()
    assert isinstance(backends["song"], Yue2Backend)
    assert backends["song"].kind == "song" and backends["song"].typical_s > 0
    assert backends["song"].command[-1] == "/data/hf-models/YuE2-RS-FTW-4.6B"


# ------------------------------------------------------------------ runner helpers (no torch)

def _runner():
    spec = importlib.util.spec_from_file_location("yue2_run", BROKER / "yue2_runner" / "run.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_runner_converts_section_tags_to_yue2_spelling():
    run = _runner()
    src = "[verse]\nline one\nline two\n[chorus]\nsing\n\n\n[Pre chorus]\nup\n[verse 2]\nagain\n[bridge]\nb\n[outro]\nbye"
    assert run.to_yue2_lyrics(src) == (
        "[Verse]\nline one\nline two\n\n[Chorus]\nsing\n\n[Pre-Chorus]\nup\n\n"
        "[Verse]\nagain\n\n[Bridge]\nb\n\n[Outro]\nbye")


def test_runner_tags_untagged_opening_lines_as_verse():
    assert _runner().to_yue2_lyrics("hello\n[chorus]\nla") == "[Verse]\nhello\n\n[Chorus]\nla"


def test_runner_token_budget_tracks_seconds():
    budget = _runner().token_budget(90)
    assert budget["max_tokens"] == 90 * 25
    assert 0.8 * 90 * 25 <= budget["min_tokens"] < budget["max_tokens"]


def test_runner_validates_jobs():
    run = _runner()
    good = {"style": "pop", "lyrics": "x", "seconds": 30, "seed": None, "out": "/tmp/a.wav"}
    assert run.validate_job(good) == good
    for bad in ({**good, "seconds": 400}, {**good, "out": ""}, {**good, "seed": "1"}, []):
        with pytest.raises(ValueError):
            run.validate_job(bad)


# ------------------------------------------------------------------ real run.py, stubbed yue2/torch

YUE2_PY = Path(os.environ.get("MUCELENT_VENV_ROOT", "/data/mucelent/venvs")) / "yue2" / "bin" / "python"

STUB_TORCH = """
import types
Tensor = type("Tensor", (), {})  # scipy's array-API probe looks for torch.Tensor
cuda = types.SimpleNamespace(
    is_available=lambda: True, get_device_name=lambda i=0: "Stub GPU",
    reset_peak_memory_stats=lambda: None, max_memory_allocated=lambda: 0)
backends = types.SimpleNamespace(cudnn=types.SimpleNamespace(enabled=True))
"""

STUB_YUE2_INIT = """
import os
print("yue2 stub: import-time print")              # Python-level stdout
os.write(1, b"yue2 stub: C-level write at import\\n")  # raw fd 1
os.write(1, b"partial line without newline ")      # would corrupt the next JSON line
from .pipeline import YuE2Pipeline
"""

STUB_YUE2_PIPELINE = """
import os, sys
import numpy as np

def model_identity(path, verify=True):
    return {"files": {}, "config_sha256": "stub"}

class _Song:
    def __init__(self):
        t = np.arange(48000) / 48000.0
        tone = 0.3 * np.sin(2 * np.pi * 440 * t)
        self.audio = np.stack([tone, tone], axis=1)
        self.truncated = {"abc": False, "semantic": False}
        self.timing = {}

class YuE2Pipeline:
    @classmethod
    def from_pretrained(cls, model, **kw):
        print("loading", model)
        return cls()

    def _load_model(self):
        os.write(1, b"C-level write during load\\n")

    def __call__(self, **kw):
        print("generating with", sorted(kw))
        sys.stdout.write("more junk\\n")
        os.write(1, b"C-level write during job\\n")
        return _Song()
"""


@pytest.mark.skipif(not YUE2_PY.exists(), reason="YuE2 venv not built (scripts/setup-yue2.sh)")
def test_real_runner_keeps_stdout_for_protocol_only(tmp_path):
    stubs = tmp_path / "stubs"
    (stubs / "torch").mkdir(parents=True)
    (stubs / "yue2").mkdir()
    (stubs / "torch" / "__init__.py").write_text(textwrap.dedent(STUB_TORCH))
    (stubs / "yue2" / "__init__.py").write_text(textwrap.dedent(STUB_YUE2_INIT))
    (stubs / "yue2" / "pipeline.py").write_text(textwrap.dedent(STUB_YUE2_PIPELINE))
    out = tmp_path / "song.wav"
    job = {"id": "j1", "style": "pop", "lyrics": "[verse]\nla la", "seconds": 10, "seed": 1, "out": str(out)}
    proc = subprocess.run(
        [str(YUE2_PY), "-u", str(BROKER / "yue2_runner" / "run.py"), "--model", "stub",
         "--identity-cache", str(tmp_path / "identity.json")],
        input=json.dumps(job) + "\n", capture_output=True, text=True, timeout=60,
        env={**os.environ, "PYTHONPATH": str(stubs), "HIP_VISIBLE_DEVICES": ""})
    assert proc.returncode == 0, proc.stderr
    lines = proc.stdout.splitlines()
    msgs = [json.loads(line) for line in lines]  # every stdout line must be protocol JSON
    assert msgs[0] == {"ready": True}
    assert len(msgs) == 2 and msgs[1]["id"] == "j1" and msgs[1]["ok"] is True, msgs
    assert msgs[1]["wav"] == str(out) and wav_info(out)[:2] == (44100, 2)
    # the junk really ran, and landed on stderr
    for junk in ("import-time print", "C-level write at import", "partial line without newline",
                 "C-level write during load", "generating with", "more junk", "C-level write during job"):
        assert junk in proc.stderr, junk


# ------------------------------------------------------------------ live

def _rms_dbfs(path) -> float:
    with wave.open(str(path)) as w:
        assert w.getsampwidth() == 2
        raw = w.readframes(w.getnframes())
    samples = struct.unpack(f"<{len(raw) // 2}h", raw)
    mean_sq = sum(s * s for s in samples) / max(len(samples), 1)
    return 20 * math.log10(math.sqrt(mean_sq) / 32768) if mean_sq else -math.inf


LIVE_LYRICS = """[verse]
The lamp is lit above the sea
I watch the road for word from thee
The gulls come home, the tide runs low
And still the post is long and slow

[chorus]
Send me a letter, send me a line
Tell me the harbour light is mine
"""


@pytest.mark.live
@pytest.mark.gpu
def test_live_yue2_renders_30s(tmp_path):
    b = Yue2Backend()
    b.load()
    try:
        start = time.monotonic()
        out = b.run({"style": "indie folk, warm, acoustic guitar, soft female vocal",
                     "lyrics": LIVE_LYRICS, "seconds": 30, "seed": 1234}, tmp_path)
        print(f"30 s render took {time.monotonic() - start:.1f} s")
    finally:
        pid = b.pid
        b.unload()
    assert not alive(pid)
    rate, channels, duration = wav_info(out)
    assert (rate, channels) == (44100, 2)
    assert duration >= 25
    assert _rms_dbfs(out) > -40
