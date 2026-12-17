"""ACE Music V1 Flash song backend: broker side (AceBackend) and the runner's pure helpers.

The runner protocol itself (load, run, unload, timeouts, process-group kill) is RunnerBackend's
and is covered in test_yue2.py; here one stub round trip proves AceBackend is wired to it.
"""
import importlib.util
import json
import sys
from pathlib import Path

import pytest

from mucelent_broker.backends import BackendError
from mucelent_broker.backends.ace import AceBackend

BROKER = Path(__file__).resolve().parents[1]
STUB = Path(__file__).with_name("stub_runner.py")
PARAMS = {"style": "indie folk, warm", "lyrics": "[verse]\nhello\n\n[chorus]\nsing", "seconds": 90, "seed": 7}


def stub(tmp_path, mode="ok"):
    jobs = tmp_path / "jobs.jsonl"
    b = AceBackend(command=[sys.executable, "-u", str(STUB)],
                   env={"STUB_MODE": mode, "STUB_JOBS": str(jobs)}, ready_timeout_s=10, grace_s=1)
    return b, jobs


def test_kind_and_name():
    b = AceBackend(command=["x"])
    assert b.kind == "song-ace" and b.name == "ACE Music" and b.typical_s > 0


def test_stub_round_trip_sends_the_job_fields(tmp_path):
    b, jobs = stub(tmp_path)
    try:
        b.load()
        wav = b.run(PARAMS, tmp_path)
    finally:
        b.unload()
    assert wav == (tmp_path / "song.wav").resolve() and wav.is_file()
    sent = json.loads(jobs.read_text().splitlines()[0])
    assert {k: sent[k] for k in ("style", "lyrics", "seconds", "seed")} == PARAMS
    assert sent["out"] == str(wav)


def test_seconds_defaults_to_90_and_seed_is_optional(tmp_path):
    job = AceBackend(command=["x"]).make_job({"style": "s", "lyrics": "l"}, tmp_path)
    assert job["seconds"] == 90 and job["seed"] is None


@pytest.mark.parametrize("bad", [
    {"lyrics": "l"},                                   # no style
    {"style": "  ", "lyrics": "l"},
    {"style": "s"},                                    # a song has lyrics; instrumentals are SA3's
    {"style": "s", "lyrics": " \n "},
    {"style": "s", "lyrics": "l", "seconds": 9},
    {"style": "s", "lyrics": "l", "seconds": 301},
    {"style": "s", "lyrics": "l", "seconds": 90.0},
    {"style": "s", "lyrics": "l", "seconds": True},
    {"style": "s", "lyrics": "l", "seed": -1},
    {"style": "s", "lyrics": "l", "seed": 2**32},
    {"style": "s", "lyrics": "l", "seed": "7"},
    {"style": "x" * 1001, "lyrics": "l"},              # ACE caps the caption at 1000
    {"style": "s" * 1000, "lyrics": "l" * 3097},       # caption + lyrics share 4096
])
def test_bad_params_rejected_before_the_runner(tmp_path, bad):
    with pytest.raises(BackendError):
        AceBackend(command=["x"]).make_job(bad, tmp_path)


def test_text_limits_are_inclusive(tmp_path):
    job = AceBackend(command=["x"]).make_job({"style": "s" * 1000, "lyrics": "l" * 3096}, tmp_path)
    assert len(job["style"]) + len(job["lyrics"]) == 4096


def test_run_timeout_scales_with_seconds_and_covers_a_cold_start():
    b = AceBackend(command=["x"])
    assert b.run_timeout(300) > b.run_timeout(90) > b.run_timeout(10)
    # Measured 2026-12-17: 300 s song in 100 s warm; a cold first render adds the model load.
    assert b.run_timeout(300) >= 600


def test_default_command_uses_ace_venv_python(monkeypatch):
    monkeypatch.delenv("MUCELENT_ACE_VENV", raising=False)
    monkeypatch.delenv("MUCELENT_ACE_MODELS", raising=False)
    b = AceBackend()
    assert b.command[0] == "/data/ace-music/.venv/bin/python"
    assert Path(b.command[2]).name == "run.py" and Path(b.command[2]).parent.name == "ace_runner"
    assert b.command[-2:] == ["--models", "/data/ace-music/models"]


def test_env_overrides_venv_and_models(monkeypatch):
    monkeypatch.setenv("MUCELENT_ACE_VENV", "/v/ace")
    monkeypatch.setenv("MUCELENT_ACE_MODELS", "/m/ace")
    b = AceBackend()
    assert b.command[0] == "/v/ace/bin/python" and b.command[-1] == "/m/ace"


def test_broker_main_wires_song_ace_kind_with_its_own_vram_need():
    from mucelent_broker.__main__ import KINDS, VRAM_NEED_GIB, real_backends
    assert "song-ace" in KINDS
    backends = real_backends()
    assert isinstance(backends["song-ace"], AceBackend)
    # Measured 2026-12-17 on the RX 7900 XTX: 17.12 GiB peak over baseline (5 min song).
    assert VRAM_NEED_GIB["song-ace"] == 19.0


def test_broker_accepts_song_ace_jobs(tmp_path):
    from fastapi.testclient import TestClient

    from mucelent_broker.app import create_app
    from mucelent_broker.fake import FakeBackend
    app = create_app({"song-ace": FakeBackend("song-ace")}, tmp_path)
    with TestClient(app) as c:
        r = c.post("/jobs", json={"kind": "song-ace", "params": {"style": "s", "lyrics": "l"}})
    assert r.status_code == 200 and r.json()["id"]


# ------------------------------------------------------------------ runner helpers (no torch)

def _runner():
    spec = importlib.util.spec_from_file_location("ace_run", BROKER / "ace_runner" / "run.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_runner_spells_section_tags_as_ace_examples_do():
    opts = _runner().build_options({"style": " pop ", "lyrics": "[verse]\na\n[pre chorus]\nb",
                                    "seconds": 90, "seed": 7, "out": "/x.wav"})
    assert opts["lyrics"] == "[Verse]\na\n\n[Pre-Chorus]\nb"
    assert opts["caption"] == "pop"


def test_runner_options_render_audio_directly_at_the_asked_length():
    opts = _runner().build_options({"style": "s", "lyrics": "l", "seconds": 120, "seed": 3, "out": "/x.wav"})
    assert opts["duration"] == 120.0 and opts["seed"] == 3
    # Direct mode, as the studio's default: no score stage, audio on.
    assert opts["music"] is True and opts["abc"] is False
    assert "score" not in opts


def test_runner_picks_a_seed_when_none_given():
    run = _runner()
    seeds = {run.build_options({"style": "s", "lyrics": "l", "seconds": 30, "seed": None, "out": "/x"})["seed"]
             for _ in range(5)}
    assert all(0 <= s < 2**32 for s in seeds) and len(seeds) > 1


@pytest.mark.parametrize("bad", [
    None, [], {"lyrics": "l", "seconds": 30, "out": "/x"},
    {"style": "s", "lyrics": "", "seconds": 30, "out": "/x"},
    {"style": "s", "lyrics": "l", "seconds": 30},
    {"style": "s", "lyrics": "l", "seconds": 5, "out": "/x"},
    {"style": "s", "lyrics": "l", "seconds": 30, "seed": 2**32, "out": "/x"},
])
def test_runner_validates_jobs(bad):
    with pytest.raises(ValueError):
        _runner().validate_job(bad)


def test_shared_section_converter_still_serves_yue2():
    """The tag converter moved to runner_common; YuE2's runner keeps its name for it."""
    spec = importlib.util.spec_from_file_location("yue2_run", BROKER / "yue2_runner" / "run.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert mod.to_yue2_lyrics("[verse]\nx") == "[Verse]\nx"
