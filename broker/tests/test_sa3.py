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
from mucelent_broker.backends.sa3 import DEFAULT_WEIGHTS, Sa3Backend

BROKER = Path(__file__).resolve().parents[1]
STUB = Path(__file__).with_name("stub_runner.py")
PARAMS = {"style": "ambient folk, slow", "seconds": 30, "seed": 7}
SAMPLE_RATE = 44100
SAMPLE_SIZE = 16777216          # medium's model_config: 380.4 s of audio
MAX_S = 374                     # 380.4 s minus upstream's 6 s duration padding, floored


def weights_dir(path: Path, sample_size: int = SAMPLE_SIZE, sample_rate: int = SAMPLE_RATE) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    (path / "model_config.json").write_text(json.dumps({
        "model_type": "diffusion_cond_inpaint", "sample_size": sample_size,
        "sample_rate": sample_rate, "audio_channels": 2,
        "model": {"conditioning": {"configs": [
            {"id": "prompt", "type": "t5gemma",
             "config": {"max_length": 256, "repo_id": "stabilityai/stable-audio-3-medium",
                        "subfolder": "t5gemma-b-b-ul2"}},
            {"id": "seconds_total", "type": "number", "config": {"min_val": 0, "max_val": 384}}]}},
    }))
    (path / "model.safetensors").write_bytes(b"")
    (path / "t5gemma-b-b-ul2").mkdir(exist_ok=True)
    return path


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    stat = Path(f"/proc/{pid}/stat")
    return stat.exists() and stat.read_text().split(") ")[1][0] != "Z"


@pytest.fixture
def backend(tmp_path):
    made = []
    weights = weights_dir(tmp_path / "weights")

    def make(mode="ok", jobs=None, **kw):
        env = {"STUB_MODE": mode}
        if jobs:
            env["STUB_JOBS"] = str(jobs)
        kw.setdefault("ready_timeout_s", 10)
        kw.setdefault("grace_s", 1)
        kw.setdefault("weights", str(weights))
        b = Sa3Backend(command=[sys.executable, "-u", str(STUB)], env=env, **kw)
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
    assert out.exists() and out.parent == tmp_path and out.name == "instrumental.wav"
    assert wav_info(out)[:2] == (44100, 2)
    sent = json.loads(jobs.read_text())
    assert sent["style"] == PARAMS["style"] and sent["seconds"] == 30 and sent["seed"] == 7
    assert sent["out"] == str(out)
    assert "lyrics" not in sent


def test_seconds_defaults_to_60_and_seed_is_optional(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    b.run({"style": "lofi piano"}, tmp_path)
    sent = json.loads(jobs.read_text())
    assert sent["seconds"] == 60 and sent["seed"] is None


def test_runner_serves_several_jobs_on_one_process(backend, tmp_path):
    b = backend()
    b.load()
    pid = b.pid
    for i in range(3):
        d = tmp_path / str(i)
        d.mkdir()
        assert b.run(PARAMS, d).exists()
    assert b.pid == pid


def test_runner_error_becomes_backend_error_and_process_survives(backend, tmp_path):
    b = backend("fail")
    b.load()
    pid = b.pid
    with pytest.raises(BackendError, match="out of memory"):
        b.run(PARAMS, tmp_path)
    assert alive(pid)


def test_max_seconds_comes_from_model_config(backend, tmp_path):
    assert backend().max_seconds == MAX_S
    short = weights_dir(tmp_path / "short", sample_size=44100 * 47)  # 47 s window -> 41 s usable
    assert backend(weights=str(short)).max_seconds == 41


def test_seconds_at_the_model_maximum_is_accepted(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    b.run({"style": "drone", "seconds": MAX_S}, tmp_path)
    assert json.loads(jobs.read_text())["seconds"] == MAX_S


@pytest.mark.parametrize("bad", [
    {},
    {"style": ""},
    {"style": "   "},
    {"style": 3},
    {"style": "pop", "seconds": 4},
    {"style": "pop", "seconds": MAX_S + 1},
    {"style": "pop", "seconds": "60"},
    {"style": "pop", "seconds": 60.0},
    {"style": "pop", "seconds": True},
    {"style": "pop", "seed": -1},
    {"style": "pop", "seed": 1.5},
    {"style": "pop", "seed": 2**63},
])
def test_bad_params_rejected_before_the_runner(backend, tmp_path, bad):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    with pytest.raises(BackendError):
        b.run(bad, tmp_path)
    assert not jobs.exists()


def test_missing_model_config_is_a_backend_error(backend, tmp_path):
    b = backend(weights=str(tmp_path / "nowhere"))
    b.load()
    with pytest.raises(BackendError, match="model_config"):
        b.run(PARAMS, tmp_path)


def test_run_without_load_raises(backend, tmp_path):
    with pytest.raises(BackendError, match="not loaded"):
        backend().run(PARAMS, tmp_path)


def test_run_timeout_scales_with_seconds():
    b = Sa3Backend(command=["x"])
    assert b.run_timeout(300) > b.run_timeout(60) > b.run_timeout(10) > 0


# ------------------------------------------------------------------ lifecycle

def test_unload_kills_process(backend):
    b = backend()
    b.load()
    pid = b.pid
    assert alive(pid)
    b.unload()
    assert not alive(pid)
    assert b.pid is None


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
        time.sleep(0.05)
    start = time.monotonic()
    b.unload()
    took = time.monotonic() - start
    assert took < 2 * grace + 1.5, f"unload took {took:.1f}s"
    assert not alive(pid)
    assert b.pid is None
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert isinstance(outcome.get("error"), BackendError), outcome


def test_runner_death_mid_job_raises_and_next_load_restarts(backend, tmp_path):
    b = backend("die")
    b.load()
    first = b.pid
    with pytest.raises(BackendError, match="exited"):
        b.run(PARAMS, tmp_path)
    assert not alive(first)
    b.load()
    assert b.pid is not None and b.pid != first


def test_load_timeout_kills_runner_and_raises(backend):
    b = backend("noready", ready_timeout_s=0.5)
    with pytest.raises(BackendError, match="ready"):
        b.load()
    assert b.pid is None


def test_errors_name_stable_audio(backend, tmp_path):
    with pytest.raises(BackendError, match="Stable Audio 3 runner is not loaded"):
        backend().run(PARAMS, tmp_path)


# ------------------------------------------------------------------ configuration

def test_default_command_uses_venv_python_runner_and_medium_weights(monkeypatch):
    monkeypatch.delenv("MUCELENT_SA3_WEIGHTS", raising=False)
    assert DEFAULT_WEIGHTS == "/data/models/stable-audio-3/medium"
    b = Sa3Backend(venv="/v/sa3")
    assert b.command[0] == "/v/sa3/bin/python"
    assert b.command[-2:] == ["--weights", DEFAULT_WEIGHTS]
    assert Path(b.command[-3]).name == "run.py" and Path(b.command[-3]).parent.name == "sa3_runner"
    assert Path(b.command[-3]).exists()


def test_weights_env_override(monkeypatch):
    monkeypatch.setenv("MUCELENT_SA3_WEIGHTS", "/elsewhere/medium")
    assert Sa3Backend(venv="/v").command[-1] == "/elsewhere/medium"
    assert Sa3Backend(venv="/v", weights="/x").command[-1] == "/x"


def test_venv_defaults_to_mucelent_venv_root(monkeypatch):
    monkeypatch.setenv("MUCELENT_VENV_ROOT", "/somewhere")
    assert Sa3Backend().command[0] == "/somewhere/sa3/bin/python"


def test_broker_main_wires_instrumental_kind():
    from mucelent_broker.__main__ import real_backends
    backends = real_backends()
    assert isinstance(backends["instrumental"], Sa3Backend)
    assert backends["instrumental"].kind == "instrumental"
    assert backends["instrumental"].typical_s > 0
    assert set(backends) == {"lyrics", "song", "song-ace", "instrumental", "cover"}


# ------------------------------------------------------------------ runner helpers (no torch)

def _runner():
    spec = importlib.util.spec_from_file_location("sa3_run", BROKER / "sa3_runner" / "run.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_runner_max_seconds_matches_backend():
    run = _runner()
    assert run.max_seconds({"sample_size": SAMPLE_SIZE, "sample_rate": SAMPLE_RATE}) == MAX_S


def test_runner_points_text_encoder_at_local_weights(tmp_path):
    run = _runner()
    w = weights_dir(tmp_path / "w")
    cfg = json.loads((w / "model_config.json").read_text())
    local = run.localise_config(cfg, str(w))
    t5 = local["model"]["conditioning"]["configs"][0]["config"]
    assert t5["model_path"] == str(w / "t5gemma-b-b-ul2")
    assert "repo_id" not in t5 and "subfolder" not in t5
    # the input is left alone
    assert cfg["model"]["conditioning"]["configs"][0]["config"]["repo_id"] == "stabilityai/stable-audio-3-medium"


def test_runner_validates_jobs():
    run = _runner()
    good = {"style": "pop", "seconds": 30, "seed": None, "out": "/tmp/a.wav"}
    assert run.validate_job(good, max_s=MAX_S) == good
    for bad in ({**good, "seconds": MAX_S + 1}, {**good, "seconds": 4}, {**good, "out": ""},
                {**good, "style": " "}, {**good, "seed": "1"}, []):
        with pytest.raises(ValueError):
            run.validate_job(bad, max_s=MAX_S)


# ------------------------------------------------------------------ real run.py, stubbed torch / stable_audio_3

SA3_PY = Path(os.environ.get("MUCELENT_VENV_ROOT", "/data/mucelent/venvs")) / "sa3" / "bin" / "python"

STUB_TORCH = """
import types
Tensor = type("Tensor", (), {})
float16, float32 = "float16", "float32"
cuda = types.SimpleNamespace(
    is_available=lambda: True, get_device_name=lambda i=0: "Stub GPU", synchronize=lambda: None,
    reset_peak_memory_stats=lambda: None, max_memory_allocated=lambda: 0)
backends = types.SimpleNamespace(cudnn=types.SimpleNamespace(enabled=True))
"""

# Mimics upstream: generate() decodes through model.pretransform.decode, then clamps to [-1, 1].
# The stub decoder is 2x too loud (peak 1.6), so a runner that trusts generate()'s output
# would hard-clip; the runner must recover the real waveform and scale it under its ceiling.
STUB_SA3_INIT = """
import os
print("flash_attn not installed, disabling Flash Attention")   # upstream prints this at import
os.write(1, b"partial line without newline ")
"""

STUB_SA3_LOADING = """
import json, os, sys
import numpy as np

class Arr:
    def __init__(self, a): self.a = np.asarray(a, dtype=np.float32)
    def __mul__(self, k): return Arr(self.a * k)
    __rmul__ = __mul__
    def __getitem__(self, i): return Arr(self.a[i])
    def clamp(self, lo, hi): return Arr(np.clip(self.a, lo, hi))
    def float(self): return self
    def to(self, *a, **k): return self
    def cpu(self): return self
    def numpy(self): return self.a
    def __array__(self, dtype=None, copy=None): return self.a

class Pretransform:
    def decode(self, latents, chunked=None):
        n = latents
        t = np.arange(n) / 44100.0
        tone = 1.6 * np.sin(2 * np.pi * 220 * t)
        return Arr(np.stack([tone, tone])[None])

class Model:
    def __init__(self):
        self.pretransform = Pretransform()

def load_diffusion_cond(cfg, ckpt, device="cuda", model_half=False):
    t5 = cfg["model"]["conditioning"]["configs"][0]["config"]
    assert "repo_id" not in t5 and os.path.isdir(t5["model_path"]), t5
    assert os.environ.get("HF_HUB_OFFLINE") == "1"
    print("loading", ckpt)
    os.write(1, b"C-level write during load\\n")
    return Model()
"""

STUB_SA3_MODEL = """
import os, sys
class StableAudioModel:
    def __init__(self, model, cfg, device, half):
        self.model = model
    def generate(self, prompt, duration, seed, sample_size, **kw):
        print("generating", prompt)
        os.write(1, b"C-level write during job\\n")
        n = int((duration + 6) * 44100)
        return self.model.pretransform.decode(n).clamp(-1, 1)[:, :, : int(duration * 44100)]
"""


@pytest.mark.skipif(not SA3_PY.exists(), reason="SA3 venv not built (scripts/setup-sa3.sh)")
def test_real_runner_keeps_stdout_for_protocol_and_limits_peaks(tmp_path):
    stubs = tmp_path / "stubs"
    (stubs / "torch").mkdir(parents=True)
    (stubs / "stable_audio_3").mkdir()
    (stubs / "torch" / "__init__.py").write_text(textwrap.dedent(STUB_TORCH))
    (stubs / "stable_audio_3" / "__init__.py").write_text(textwrap.dedent(STUB_SA3_INIT))
    (stubs / "stable_audio_3" / "loading_utils.py").write_text(textwrap.dedent(STUB_SA3_LOADING))
    (stubs / "stable_audio_3" / "model.py").write_text(textwrap.dedent(STUB_SA3_MODEL))
    weights = weights_dir(tmp_path / "w")
    out = tmp_path / "instrumental.wav"
    job = {"id": "j1", "style": "drone", "seconds": 10, "seed": 1, "out": str(out)}
    proc = subprocess.run(
        [str(SA3_PY), "-u", str(BROKER / "sa3_runner" / "run.py"), "--weights", str(weights)],
        input=json.dumps(job) + "\n", capture_output=True, text=True, timeout=60,
        env={**os.environ, "PYTHONPATH": str(stubs), "HIP_VISIBLE_DEVICES": "", "HF_HUB_OFFLINE": "1"})
    assert proc.returncode == 0, proc.stderr
    msgs = [json.loads(line) for line in proc.stdout.splitlines()]  # stdout is protocol only
    assert msgs[0] == {"ready": True}
    assert len(msgs) == 2 and msgs[1]["id"] == "j1" and msgs[1]["ok"] is True, msgs
    assert msgs[1]["wav"] == str(out)
    rate, channels, duration = wav_info(out)
    assert (rate, channels) == (44100, 2) and abs(duration - 10) < 0.01
    with wave.open(str(out)) as w:
        raw = w.readframes(w.getnframes())
    samples = struct.unpack(f"<{len(raw) // 2}h", raw)
    peak = max(abs(s) for s in samples) / 32768
    assert 0.9 < peak <= 0.98 + 1 / 32768, peak  # one 16-bit step of rounding
    # a scaled sine, not a clipped one: almost no samples sit at the peak
    assert sum(1 for s in samples if abs(s) / 32768 >= peak - 1e-4) < len(samples) * 0.01
    for junk in ("flash_attn not installed", "partial line without newline",
                 "C-level write during load", "generating drone", "C-level write during job"):
        assert junk in proc.stderr, junk


# ------------------------------------------------------------------ live

def _stats(path):
    with wave.open(str(path)) as w:
        assert w.getsampwidth() == 2
        raw = w.readframes(w.getnframes())
    samples = struct.unpack(f"<{len(raw) // 2}h", raw)
    mean_sq = sum(s * s for s in samples) / max(len(samples), 1)
    rms = 20 * math.log10(math.sqrt(mean_sq) / 32768) if mean_sq else -math.inf
    return rms, max(abs(s) for s in samples) / 32768


@pytest.mark.live
@pytest.mark.gpu
def test_live_sa3_renders_20s(tmp_path):
    b = Sa3Backend()
    start = time.monotonic()
    b.load()
    loaded = time.monotonic()
    try:
        out = b.run({"style": "warm lofi piano, vinyl crackle, slow", "seconds": 20, "seed": 1234},
                    tmp_path)
        print(f"load {loaded - start:.1f} s, 20 s render {time.monotonic() - loaded:.1f} s")
    finally:
        pid = b.pid
        b.unload()
    assert not alive(pid)
    rate, channels, duration = wav_info(out)
    assert (rate, channels) == (44100, 2)
    assert duration >= 18
    rms, peak = _stats(out)
    assert rms > -40
    assert peak <= 0.98 + 1 / 32768
