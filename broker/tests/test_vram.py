from mucelent_broker.vram import free_vram_bytes


def card(root, name, total, used):
    d = root / name / "device"
    d.mkdir(parents=True)
    (d / "mem_info_vram_total").write_text(f"{total}\n")
    (d / "mem_info_vram_used").write_text(f"{used}\n")


def test_reads_free_memory_of_the_largest_card(tmp_path):
    card(tmp_path, "card0", 2_000, 500)       # integrated graphics
    card(tmp_path, "card1", 24_000, 4_000)
    (tmp_path / "card1-DP-1").mkdir()          # connector entries have no counters
    assert free_vram_bytes(tmp_path) == 20_000


def test_none_when_no_card_reports_memory(tmp_path):
    (tmp_path / "card0" / "device").mkdir(parents=True)
    assert free_vram_bytes(tmp_path) is None
    assert free_vram_bytes(tmp_path / "missing") is None


def test_none_when_counters_are_garbage(tmp_path):
    card(tmp_path, "card0", "x", 1)
    assert free_vram_bytes(tmp_path) is None


def test_gate_defaults_overrides_and_off_switch(monkeypatch):
    import pytest
    from mucelent_broker.__main__ import vram_gate
    from mucelent_broker.vram import GIB
    monkeypatch.delenv("MUCELENT_VRAM_CHECK", raising=False)
    monkeypatch.delenv("MUCELENT_VRAM_NEED_GIB", raising=False)
    assert vram_gate()["vram_need"] == {"lyrics": 18 * GIB, "song": 12 * GIB, "song-ace": 19 * GIB,
                                        "instrumental": 9 * GIB, "cover": 19 * GIB}
    monkeypatch.setenv("MUCELENT_VRAM_NEED_GIB", "song=14.5, lyrics=0")
    need = vram_gate()["vram_need"]
    assert need["song"] == int(14.5 * GIB) and need["lyrics"] == 0 and need["instrumental"] == 9 * GIB
    for bad in ("video=3", "song=lots", "song=-1"):
        monkeypatch.setenv("MUCELENT_VRAM_NEED_GIB", bad)
        with pytest.raises(SystemExit):
            vram_gate()
    monkeypatch.setenv("MUCELENT_VRAM_CHECK", "0")
    assert vram_gate() == {}


def test_default_gate_includes_cover(monkeypatch):
    from mucelent_broker.__main__ import vram_gate
    from mucelent_broker.vram import GIB
    monkeypatch.delenv("MUCELENT_VRAM_CHECK", raising=False)
    monkeypatch.delenv("MUCELENT_VRAM_NEED_GIB", raising=False)
    assert vram_gate()["vram_need"]["cover"] == 19 * GIB
    monkeypatch.setenv("MUCELENT_VRAM_NEED_GIB", "cover=17")
    assert vram_gate()["vram_need"]["cover"] == 17 * GIB
