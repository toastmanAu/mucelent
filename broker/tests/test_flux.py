import importlib.util
import json
import os
import struct
import subprocess
import sys
import threading
import time
import zlib
from pathlib import Path

import pytest

from mucelent_broker.backends import BackendError
from mucelent_broker.backends.flux import DEFAULT_WEIGHTS, FluxBackend

BROKER = Path(__file__).resolve().parents[1]
STUB = Path(__file__).with_name("stub_runner.py")
PARAMS = {"prompt": "a lighthouse under an aurora, painterly", "count": 4, "seed": 7}
FLUX_PY = Path(os.environ.get("MUCELENT_VENV_ROOT", "/data/mucelent/venvs")) / "flux" / "bin" / "python"


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    stat = Path(f"/proc/{pid}/stat")
    return stat.exists() and stat.read_text().split(") ")[1][0] != "Z"


@pytest.fixture
def backend():
    made = []

    def make(mode="ok", jobs=None, **kw):
        env = {"STUB_MODE": mode}
        if jobs:
            env["STUB_JOBS"] = str(jobs)
        kw.setdefault("ready_timeout_s", 10)
        kw.setdefault("grace_s", 1)
        b = FluxBackend(command=[sys.executable, "-u", str(STUB)], env=env, **kw)
        made.append(b)
        return b
    yield make
    for b in made:
        b.unload()


def png_size(path: Path) -> tuple[int, int]:
    """Width and height of a PNG, after checking every chunk's CRC and that IDAT inflates."""
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", path
    pos, idat, size = 8, b"", None
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        tag, body = data[pos + 4:pos + 8], data[pos + 8:pos + 8 + length]
        (crc,) = struct.unpack(">I", data[pos + 8 + length:pos + 12 + length])
        assert zlib.crc32(tag + body) == crc, (path, tag)
        if tag == b"IHDR":
            size = struct.unpack(">II", body[:8])
        elif tag == b"IDAT":
            idat += body
        pos += 12 + length
        if tag == b"IEND":
            break
    assert size is not None and zlib.decompress(idat), path
    return size


# ------------------------------------------------------------------ protocol

def test_run_returns_directory_with_count_pngs(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    out = b.run(PARAMS, tmp_path)
    assert out.is_dir() and out.parent == tmp_path
    assert sorted(p.name for p in out.iterdir()) == ["0.png", "1.png", "2.png", "3.png"]
    assert all(png_size(out / f"{i}.png") == (1024, 1024) for i in range(4))
    sent = json.loads(jobs.read_text())
    assert sent["prompt"] == PARAMS["prompt"] and sent["count"] == 4 and sent["seed"] == 7
    assert sent["out"] == str(out)


def test_count_and_seed_are_optional(backend, tmp_path):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    out = b.run({"prompt": "neon city", "count": 1}, tmp_path / "one")
    assert sorted(p.name for p in out.iterdir()) == ["0.png"]
    out = b.run({"prompt": "neon city"}, tmp_path / "default")
    assert len(list(out.iterdir())) == 4
    sent = [json.loads(line) for line in jobs.read_text().splitlines()]
    assert [s["count"] for s in sent] == [1, 4] and sent[0]["seed"] is None


def test_runner_serves_several_jobs_on_one_process(backend, tmp_path):
    b = backend()
    b.load()
    pid = b.pid
    for i in range(3):
        assert len(list(b.run(PARAMS, tmp_path / str(i)).iterdir())) == 4
    assert b.pid == pid


@pytest.mark.parametrize("bad", [
    {},
    {"prompt": ""},
    {"prompt": "   "},
    {"prompt": 3},
    {"prompt": "x" * 601},
])
def test_rejects_empty_or_overlong_prompt(backend, tmp_path, bad):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    with pytest.raises(BackendError, match="prompt"):
        b.run(bad, tmp_path)
    assert not jobs.exists()


def test_prompt_of_600_characters_is_accepted(backend, tmp_path):
    b = backend()
    b.load()
    assert b.run({"prompt": "x" * 600, "count": 1}, tmp_path).is_dir()


@pytest.mark.parametrize("count", [0, 5, -1, "4", 4.0, True, None])
def test_rejects_count_out_of_range(backend, tmp_path, count):
    jobs = tmp_path / "jobs.jsonl"
    b = backend(jobs=jobs)
    b.load()
    with pytest.raises(BackendError, match="count"):
        b.run({"prompt": "sea", "count": count}, tmp_path)
    assert not jobs.exists()


@pytest.mark.parametrize("seed", [-1, 1.5, "1", 2**63])
def test_rejects_bad_seed(backend, tmp_path, seed):
    b = backend()
    b.load()
    with pytest.raises(BackendError, match="seed"):
        b.run({"prompt": "sea", "seed": seed}, tmp_path)


def test_runner_reporting_a_missing_image_fails(backend, tmp_path):
    b = backend("missing")
    b.load()
    with pytest.raises(BackendError, match="missing image"):
        b.run(PARAMS, tmp_path)


def test_runner_leaving_an_extra_file_fails(backend, tmp_path):
    b = backend("extra")
    b.load()
    with pytest.raises(BackendError, match="unexpected file"):
        b.run(PARAMS, tmp_path)


def test_runner_writing_a_wrong_size_image_fails(backend, tmp_path):
    b = backend("small")
    b.load()
    with pytest.raises(BackendError, match="1024"):
        b.run(PARAMS, tmp_path)


def test_runner_reporting_another_directory_fails(backend, tmp_path):
    b = backend("elsewhere")
    b.load()
    with pytest.raises(BackendError, match="directory"):
        b.run(PARAMS, tmp_path)


def test_runner_error_becomes_backend_error_and_process_survives(backend, tmp_path):
    b = backend("fail")
    b.load()
    pid = b.pid
    with pytest.raises(BackendError, match="FLUX.2 klein failed: CUDA out of memory"):
        b.run(PARAMS, tmp_path)
    assert alive(pid)


def test_run_without_load_raises(backend, tmp_path):
    with pytest.raises(BackendError, match="FLUX.2 klein runner is not loaded"):
        backend().run(PARAMS, tmp_path)


def test_run_timeout_covers_a_cold_miopen_cache():
    b = FluxBackend(command=["x"])
    # the first decode on a cold MIOpen database took 193 s; the rest of a cold set ~25 s
    assert b.run_timeout(1) >= 300
    assert b.run_timeout(4) > b.run_timeout(1)


# ------------------------------------------------------------------ lifecycle

def test_unload_mid_run_raises_backend_error(backend, tmp_path):
    grace = 1.0
    b = backend("hang", jobs=tmp_path / "jobs.jsonl", grace_s=grace, run_timeout_s=60)
    b.load()
    pid = b.pid
    outcome = {}

    def job():
        try:
            outcome["result"] = b.run(PARAMS, tmp_path / "out")
        except BaseException as exc:  # noqa: BLE001 - recorded for the assertion below
            outcome["error"] = exc

    worker = threading.Thread(target=job)
    worker.start()
    deadline = time.monotonic() + 5
    while not (tmp_path / "jobs.jsonl").exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    start = time.monotonic()
    b.unload()
    assert time.monotonic() - start < 2 * grace + 1.5
    assert not alive(pid) and b.pid is None
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert isinstance(outcome.get("error"), BackendError), outcome


def test_runner_death_mid_job_raises(backend, tmp_path):
    b = backend("die")
    b.load()
    with pytest.raises(BackendError, match="exited"):
        b.run(PARAMS, tmp_path)


# ------------------------------------------------------------------ configuration

def test_default_command_uses_flux_venv_and_weights(monkeypatch):
    monkeypatch.delenv("MUCELENT_FLUX_WEIGHTS", raising=False)
    assert DEFAULT_WEIGHTS == "/data/mucelent/cache/flux2-klein-4b"
    b = FluxBackend(venv="/v/flux")
    assert b.command[0] == "/v/flux/bin/python"
    assert b.command[-2:] == ["--weights", DEFAULT_WEIGHTS]
    runner = Path(b.command[-3])
    assert runner.name == "run.py" and runner.parent.name == "flux_runner" and runner.exists()


def test_weights_and_venv_env_overrides(monkeypatch):
    monkeypatch.setenv("MUCELENT_FLUX_WEIGHTS", "/elsewhere/klein")
    monkeypatch.setenv("MUCELENT_VENV_ROOT", "/somewhere")
    b = FluxBackend()
    assert b.command[0] == "/somewhere/flux/bin/python" and b.command[-1] == "/elsewhere/klein"


def test_runner_uses_the_users_miopen_databases(monkeypatch):
    monkeypatch.delenv("MIOPEN_USER_DB_PATH", raising=False)
    monkeypatch.delenv("MIOPEN_CUSTOM_CACHE_DIR", raising=False)
    env = FluxBackend(command=["x"]).base_env()
    assert env["MIOPEN_USER_DB_PATH"] == str(Path.home() / ".config" / "miopen")
    assert env["MIOPEN_CUSTOM_CACHE_DIR"] == str(Path.home() / ".cache" / "miopen")
    assert env["HF_HUB_OFFLINE"] == "1"
    monkeypatch.setenv("MIOPEN_USER_DB_PATH", "/db")
    assert FluxBackend(command=["x"]).base_env()["MIOPEN_USER_DB_PATH"] == "/db"


def test_broker_main_wires_cover_kind():
    from mucelent_broker.__main__ import KINDS, real_backends
    backends = real_backends()
    assert isinstance(backends["cover"], FluxBackend)
    assert backends["cover"].kind == "cover" and backends["cover"].typical_s > 0
    assert "cover" in KINDS


# ------------------------------------------------------------------ fake backend

def test_fake_cover_job_writes_valid_tiny_pngs(tmp_path):
    from mucelent_broker.fake import FakeBackend
    out = FakeBackend("cover", delay_s=0).run({"prompt": "sea", "count": 3}, tmp_path)
    assert out.is_dir()
    assert sorted(p.name for p in out.iterdir()) == ["0.png", "1.png", "2.png"]
    sizes = {png_size(out / f"{i}.png") for i in range(3)}
    assert len(sizes) == 1 and next(iter(sizes))[0] <= 64
    with pytest.raises(BackendError, match="count"):
        FakeBackend("cover", delay_s=0).run({"prompt": "sea", "count": 9}, tmp_path / "x")


@pytest.mark.skipif(not FLUX_PY.exists(), reason="flux venv not built (scripts/setup-flux.sh)")
def test_fake_cover_pngs_open_with_pillow(tmp_path):
    from mucelent_broker.fake import FakeBackend
    out = FakeBackend("cover", delay_s=0).run({"prompt": "sea", "count": 2}, tmp_path)
    check = ("import sys; from PIL import Image\n"
             "for p in sys.argv[1:]:\n"
             "    im = Image.open(p); im.load(); print(im.format, im.size)\n")
    proc = subprocess.run([str(FLUX_PY), "-I", "-c", check, *map(str, sorted(out.iterdir()))],
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.count("PNG") == 2


# ------------------------------------------------------------------ runner helpers (no torch)

def _runner():
    spec = importlib.util.spec_from_file_location("flux_run", BROKER / "flux_runner" / "run.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_runner_validates_jobs():
    run = _runner()
    good = {"prompt": "sea", "count": 4, "seed": None, "out": "/tmp/cover"}
    assert run.validate_job(good) == good
    for bad in ({**good, "prompt": " "}, {**good, "prompt": "x" * 601}, {**good, "count": 0},
                {**good, "count": 5}, {**good, "count": True}, {**good, "out": ""},
                {**good, "seed": -1}, {**good, "seed": "1"}, []):
        with pytest.raises(ValueError):
            run.validate_job(bad)


def test_runner_seeds_are_consecutive_from_the_job_seed():
    run = _runner()
    assert run.seeds_for({"seed": 10, "count": 4}) == [10, 11, 12, 13]
    rnd = run.seeds_for({"seed": None, "count": 2})
    assert len(rnd) == 2 and rnd[1] == rnd[0] + 1


# ------------------------------------------------------------------ live

@pytest.mark.live
@pytest.mark.gpu
def test_live_flux_renders_two_covers(tmp_path):
    b = FluxBackend()
    start = time.monotonic()
    b.load()
    loaded = time.monotonic()
    try:
        out = b.run({"prompt": "album cover, a red fox in snow, painterly, no text", "count": 2,
                     "seed": 1}, tmp_path)
        print(f"load {loaded - start:.1f} s, 2 images {time.monotonic() - loaded:.1f} s")
    finally:
        pid = b.pid
        b.unload()
    assert not alive(pid)
    assert [png_size(out / f"{i}.png") for i in range(2)] == [(1024, 1024)] * 2
