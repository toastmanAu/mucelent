"""Lyrics and style generation through a local Ollama model."""
from __future__ import annotations

import json
import re
from pathlib import Path

import httpx

from . import BackendError

STYLE_MAX = 200
TIMEOUT_S = 180.0
SECTION_RE = re.compile(r"\[\s*(verse|chorus|bridge|outro|intro)\s*\]", re.I)

SCHEMA = {
    "type": "object",
    "properties": {"style": {"type": "string"}, "lyrics": {"type": "string"}},
    "required": ["style", "lyrics"],
}

SYSTEM = """You write songs for a listener who types a plain idea.
Reply with JSON holding two fields.

style: a short, comma-separated list of tags a music model can follow: genre, mood, \
lead instruments, and vocal type (for example "indie folk, warm, acoustic guitar, soft female vocal"). \
Under 150 characters. Never name real artists, bands or songs.

lyrics: original, singable lyrics, about 8 to 12 lines per verse and chorus combined, with short lines \
and natural rhyme. Mark every section on its own line with a lowercase tag: [verse], [chorus], \
[bridge] or [outro]. Include at least one [verse] and one [chorus]. No titles, no chords, \
no stage directions, no text outside the tagged sections. Do not quote or imitate existing songs."""

SYSTEM_INSTRUMENTAL = """You describe instrumental pieces for a listener who types a plain idea.
Reply with JSON holding two fields.

style: a short, comma-separated list of tags a music model can follow: genre, mood, tempo feel and \
lead instruments (for example "ambient, dreamy, slow, soft piano, warm pads"). Under 150 characters. \
Never name real artists, bands or songs. There are no vocals.

lyrics: always an empty string."""


def _normalise_tags(lyrics: str) -> str:
    return SECTION_RE.sub(lambda m: f"[{m.group(1).lower()}]", lyrics).strip()


def _has_required_sections(lyrics: str) -> bool:
    found = {m.group(1).lower() for m in SECTION_RE.finditer(lyrics)}
    return {"verse", "chorus"} <= found


class TextBackend:
    kind = "lyrics"
    typical_s = 15  # live run on driveThree: ~13 s cold (load + generate)

    def __init__(self, model: str = "qwen3.5:9b", url: str = "http://127.0.0.1:11434"):
        self.model = model
        self.url = url.rstrip("/")

    def load(self) -> None:
        # No-op: Ollama loads on the first request, and the first run pays that cost anyway.
        pass

    def unload(self) -> None:
        with httpx.Client(timeout=30.0) as client:
            client.post(f"{self.url}/api/generate",
                        json={"model": self.model, "keep_alive": 0}).raise_for_status()

    def run(self, params: dict, out_dir: Path) -> Path:
        instrumental = params.get("kind") == "instrumental"
        messages = self._messages(params, instrumental)
        attempts = 1 if instrumental else 2
        for attempt in range(attempts):
            data = self._chat(messages)
            style = str(data.get("style", "")).strip()[:STYLE_MAX].strip()
            if instrumental:
                result = {"style": style, "lyrics": ""}
                break
            lyrics = _normalise_tags(str(data.get("lyrics", "")))
            if _has_required_sections(lyrics):
                result = {"style": style, "lyrics": lyrics}
                break
        else:
            raise BackendError("model output lacked [verse] and [chorus] sections after retry")
        out = Path(out_dir) / "result.json"
        out.write_text(json.dumps(result, ensure_ascii=False))
        return out

    def _messages(self, params: dict, instrumental: bool) -> list[dict]:
        idea = str(params["idea"])
        user = f"Song idea: {idea}"
        prev, instruction = params.get("previous_lyrics"), params.get("instruction")
        if prev and instruction and not instrumental:
            user += (f"\n\nPrevious lyrics:\n{prev}\n\nRevise them as follows: {instruction}\n"
                     "Return the full revised lyrics and a matching style.")
        return [{"role": "system", "content": SYSTEM_INSTRUMENTAL if instrumental else SYSTEM},
                {"role": "user", "content": user}]

    def _chat(self, messages: list[dict]) -> dict:
        body = {"model": self.model, "messages": messages, "format": SCHEMA,
                "stream": False, "think": False, "keep_alive": 0}
        try:
            with httpx.Client(timeout=TIMEOUT_S) as client:
                r = client.post(f"{self.url}/api/chat", json=body)
                r.raise_for_status()
            data = json.loads(r.json()["message"]["content"])
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            raise BackendError(f"Ollama request failed: {exc}") from exc
        if not isinstance(data, dict):
            raise BackendError("Ollama returned non-object JSON")
        return data
