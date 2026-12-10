"""Provider configuration, loaded from YAML."""
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, Field


class ProviderConfig(BaseModel):
    id: str
    name: str
    public_url: str
    fnn_rpc_url: str
    fnn_ws_addr: str
    price_shannons: int
    allowance: int = 10
    costs: dict[str, int] = Field(
        default_factory=lambda: {"song": 3, "instrumental": 2, "lyrics": 1}
    )
    kinds: list[Literal["song", "instrumental"]]
    max_queue_eta_s: int = 1800
    broker_url: str
    data_dir: str

    @classmethod
    def load(cls, path: str | Path) -> "ProviderConfig":
        with open(path, encoding="utf-8") as f:
            return cls.model_validate(yaml.safe_load(f))
