"""Provider configuration, loaded from YAML."""
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator

DEFAULT_ALLOWANCE = 10
DEFAULT_COSTS: dict[str, int] = {"song": 3, "instrumental": 2, "lyrics": 1}


class ProviderConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    name: str
    public_url: str
    fnn_rpc_url: str
    fnn_ws_addr: str
    # Plain TCP multiaddr for a listener's own fnn (bring-your-own node): native fnn has no TLS
    # transport, so it cannot dial fnn_ws_addr when that is /wss. None: not published.
    fnn_p2p_addr: str | None = None
    price_shannons: int
    allowance: int = Field(default=DEFAULT_ALLOWANCE, gt=0)
    costs: dict[str, int] = Field(default_factory=lambda: dict(DEFAULT_COSTS))
    kinds: list[Literal["song", "instrumental"]]
    # Which model renders this provider's songs: YuE2 (broker kind "song") or ACE Music V1 Flash
    # (broker kind "song-ace"). Instrumentals are Stable Audio either way.
    song_engine: Literal["yue2", "ace"] = "yue2"
    max_queue_eta_s: int = 1800
    max_open_invoices: int = Field(default=20, gt=0)  # global cap on open unpaid invoices
    # Per client (IPv4 address or IPv6 /48; CF-Connecting-IP from cloudflared on loopback).
    max_open_invoices_per_ip: int = Field(default=2, gt=0)
    drafts_per_ip_per_hour: int = Field(default=6, gt=0)
    # A draft is refused (503 busy) while more lyrics jobs than this already wait at the broker,
    # or while the broker's queue ETA is above half of max_queue_eta_s: paid work comes first.
    max_queued_lyrics: int = Field(default=2, ge=0)
    # Cover art for an unlocked request, per option. 0 turns covers off.
    cover_price_shannons: int = Field(default=0, ge=0)
    covers_per_ip_per_hour: int = Field(default=6, gt=0)
    broker_url: str
    data_dir: str
    site_origin: str = "http://127.0.0.1:5173"
    # More origins the web app may be served from (e.g. a local site next to the public one).
    extra_origins: list[str] = Field(default_factory=list)

    @field_validator("costs")
    @classmethod
    def _merge_costs(cls, v: dict[str, int]) -> dict[str, int]:
        # A partial override is merged onto the defaults, never replaces them.
        if any(c <= 0 for c in v.values()):
            raise ValueError("costs must be positive")
        return {**DEFAULT_COSTS, **v}

    @classmethod
    def load(cls, path: str | Path) -> "ProviderConfig":
        with open(path, encoding="utf-8") as f:
            return cls.model_validate(yaml.safe_load(f))
