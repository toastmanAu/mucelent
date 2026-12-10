import subprocess
from pathlib import Path

import pytest

from mucelent_provider.media import MediaError, encode_full, make_preview


def _sine(path: Path, seconds: int, channels: int = 2) -> Path:
    subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
         "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}:sample_rate=44100",
         "-ac", str(channels), str(path)],
        check=True,
    )
    return path


def _probe(path: Path, entry: str) -> str:
    return subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", entry,
         "-of", "default=nw=1:nk=1", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


def _duration(path: Path) -> float:
    return float(_probe(path, "format=duration"))


@pytest.fixture(scope="module")
def wav60(tmp_path_factory) -> Path:
    return _sine(tmp_path_factory.mktemp("wav") / "song.wav", 60)


def test_preview_is_30s_mono_opus(wav60, tmp_path):
    out = tmp_path / "sub" / "p.ogg"
    assert make_preview(wav60, out) == out
    assert 29.5 <= _duration(out) <= 30.5
    assert _probe(out, "stream=channels") == "1"
    assert _probe(out, "stream=codec_name") == "opus"


def test_preview_of_short_input_keeps_all(tmp_path):
    wav = _sine(tmp_path / "short.wav", 10)
    out = make_preview(wav, tmp_path / "p.ogg")
    assert 9.5 <= _duration(out) <= 10.5


def test_full_encode_is_stereo_full_length(wav60, tmp_path):
    out = tmp_path / "a" / "f.ogg"
    assert encode_full(wav60, out) == out
    assert 59.5 <= _duration(out) <= 60.5
    assert _probe(out, "stream=channels") == "2"


def test_full_encode_upmixes_mono(tmp_path):
    wav = _sine(tmp_path / "m.wav", 3, channels=1)
    out = encode_full(wav, tmp_path / "f.ogg")
    assert _probe(out, "stream=channels") == "2"


def test_overwrites_existing_out(wav60, tmp_path):
    out = tmp_path / "p.ogg"
    out.write_bytes(b"old")
    make_preview(wav60, out)
    assert out.stat().st_size > 100


def test_non_audio_input_raises(tmp_path):
    bad = tmp_path / "x.wav"
    bad.write_text("not audio")
    with pytest.raises(MediaError):
        make_preview(bad, tmp_path / "p.ogg")
    with pytest.raises(MediaError):
        encode_full(bad, tmp_path / "f.ogg")


def test_missing_input_raises(tmp_path):
    with pytest.raises(MediaError):
        encode_full(tmp_path / "nope.wav", tmp_path / "f.ogg")
