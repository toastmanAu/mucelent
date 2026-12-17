from pathlib import Path

import pytest
from pydantic import ValidationError

from mucelent_provider import config as cfg
from mucelent_provider import store as store_mod
from mucelent_provider.config import ProviderConfig

BASE = (
    "id: a\nname: n\npublic_url: u\nfnn_rpc_url: r\nfnn_ws_addr: w\n"
    "price_shannons: 5\nkinds: [song, instrumental]\nbroker_url: b\ndata_dir: d\n"
)


def load(tmp_path, extra="", base=BASE):
    p = tmp_path / "c.yaml"
    p.write_text(base + extra)
    return ProviderConfig.load(p)


def test_valid_yaml_loads(tmp_path):
    c = load(tmp_path)
    assert (c.id, c.name, c.price_shannons, c.kinds) == ("a", "n", 5, ["song", "instrumental"])
    assert c.broker_url == "b" and c.data_dir == "d"


def test_defaults_applied(tmp_path):
    c = load(tmp_path)
    assert c.allowance == 10 and c.max_queue_eta_s == 1800
    assert c.costs == {"song": 3, "instrumental": 2, "lyrics": 1}


def test_missing_required_field_raises(tmp_path):
    with pytest.raises(ValidationError):
        load(tmp_path, base=BASE.replace("broker_url: b\n", ""))


def test_unknown_key_rejected(tmp_path):
    with pytest.raises(ValidationError):
        load(tmp_path, "price_shanons: 9\n")


def test_partial_costs_merge_onto_defaults(tmp_path):
    c = load(tmp_path, "costs: {song: 5}\n")
    assert c.costs == {"song": 5, "instrumental": 2, "lyrics": 1}


@pytest.mark.parametrize("extra", ["costs: {song: 0}\n", "costs: {lyrics: -1}\n",
                                   "allowance: 0\n", "allowance: -3\n"])
def test_non_positive_values_rejected(tmp_path, extra):
    with pytest.raises(ValidationError):
        load(tmp_path, extra)


def test_defaults_have_single_source():
    assert store_mod.DEFAULT_COSTS is cfg.DEFAULT_COSTS
    assert store_mod.DEFAULT_ALLOWANCE is cfg.DEFAULT_ALLOWANCE


def test_site_origin_default_and_override(tmp_path):
    assert load(tmp_path).site_origin == "http://127.0.0.1:5173"
    assert load(tmp_path, "site_origin: https://mucelent.example\n").site_origin == (
        "https://mucelent.example")


def test_example_config_loads():
    from pathlib import Path
    c = ProviderConfig.load(Path(__file__).parent.parent / "config.example.yaml")
    assert c.max_queue_eta_s == 1800 and c.costs == {"song": 3, "instrumental": 2, "lyrics": 1}


def test_max_open_invoices_default_and_positive(tmp_path):
    assert load(tmp_path).max_open_invoices == 20
    assert load(tmp_path, "max_open_invoices: 3\n").max_open_invoices == 3
    with pytest.raises(ValidationError):
        load(tmp_path, "max_open_invoices: 0\n")


def test_extra_origins_default_empty_and_load(tmp_path):
    assert load(tmp_path).extra_origins == []
    c = load(tmp_path, 'extra_origins: ["http://127.0.0.1:8480"]\n')
    assert c.extra_origins == ["http://127.0.0.1:8480"]


def test_fnn_p2p_addr_optional(tmp_path):
    assert load(tmp_path).fnn_p2p_addr is None
    c = load(tmp_path, "fnn_p2p_addr: /ip4/127.0.0.1/tcp/8240/p2p/QmPeer\n")
    assert c.fnn_p2p_addr == "/ip4/127.0.0.1/tcp/8240/p2p/QmPeer"


def test_song_engine_defaults_to_yue2_and_accepts_ace(tmp_path):
    base = ("id: a\nname: n\npublic_url: u\nfnn_rpc_url: r\nfnn_ws_addr: w\nprice_shannons: 5\n"
            "kinds: [song]\nbroker_url: b\ndata_dir: d\n")
    p = tmp_path / "c.yaml"
    p.write_text(base)
    assert ProviderConfig.load(p).song_engine == "yue2"
    p.write_text(base + "song_engine: ace\n")
    assert ProviderConfig.load(p).song_engine == "ace"
    p.write_text(base + "song_engine: musicgen\n")
    with pytest.raises(ValueError):
        ProviderConfig.load(p)


def test_live_provider_b_runs_ace():
    cfg = ProviderConfig.load(Path(__file__).resolve().parents[2] / "ops" / "providers" / "b.yaml")
    assert cfg.name == "Loop Garage" and cfg.song_engine == "ace"
    a = ProviderConfig.load(Path(__file__).resolve().parents[2] / "ops" / "providers" / "a.yaml")
    assert a.song_engine == "yue2"
