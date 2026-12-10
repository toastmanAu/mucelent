import importlib.util
import json
import math
import os
import struct
import sys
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
