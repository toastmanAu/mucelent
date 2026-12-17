import pytest

from mucelent_broker.__main__ import IDLE_UNLOAD_S, idle_unload


def test_default_unloads_only_ace_after_ten_minutes(monkeypatch):
    monkeypatch.delenv("MUCELENT_IDLE_UNLOAD_S", raising=False)
    assert idle_unload() == {"idle_unload_s": {"song-ace": 600.0}}
    assert IDLE_UNLOAD_S == {"song-ace": 600.0}


def test_env_overrides_per_kind_and_zero_turns_it_off(monkeypatch):
    monkeypatch.setenv("MUCELENT_IDLE_UNLOAD_S", "song-ace=0, song=300")
    assert idle_unload() == {"idle_unload_s": {"song": 300.0}}


@pytest.mark.parametrize("bad", ["nope=60", "song=abc", "song=-1", "song"])
def test_bad_env_refuses_to_start(monkeypatch, bad):
    monkeypatch.setenv("MUCELENT_IDLE_UNLOAD_S", bad)
    with pytest.raises(SystemExit):
        idle_unload()
