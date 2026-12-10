import json

import httpx
import pytest
import respx

from mucelent_broker.backends import BackendError
from mucelent_broker.backends.text import TextBackend

URL = "http://127.0.0.1:11434"
GOOD = "[Verse]\nwalking home\n\n[CHORUS]\nsing it loud\n"


def reply(style, lyrics):
    return httpx.Response(200, json={"message": {"content": json.dumps({"style": style, "lyrics": lyrics})}})


def run(params, tmp_path):
    return json.loads(TextBackend().run(params, tmp_path).read_text())


@respx.mock
def test_request_uses_schema_and_keep_alive_zero(tmp_path):
    route = respx.post(f"{URL}/api/chat").mock(return_value=reply("pop, warm", GOOD))
    out = run({"idea": "a rainy walk", "kind": "song"}, tmp_path)
    body = json.loads(route.calls[0].request.content)
    assert body["keep_alive"] == 0 and body["stream"] is False
    assert body["format"]["properties"].keys() >= {"style", "lyrics"}
    assert "a rainy walk" in json.dumps(body["messages"])
    assert out["lyrics"].startswith("[verse]") and "[chorus]" in out["lyrics"]
    assert "[Verse]" not in out["lyrics"] and "[CHORUS]" not in out["lyrics"]


@respx.mock
def test_missing_sections_retries_once_then_raises(tmp_path):
    route = respx.post(f"{URL}/api/chat").mock(return_value=reply("pop", "[verse]\nno chorus"))
    with pytest.raises(BackendError):
        run({"idea": "x", "kind": "song"}, tmp_path)
    assert route.call_count == 2


@respx.mock
def test_retry_recovers(tmp_path):
    respx.post(f"{URL}/api/chat").mock(side_effect=[reply("pop", "la la"), reply("pop", GOOD)])
    assert "[chorus]" in run({"idea": "x", "kind": "song"}, tmp_path)["lyrics"]


@respx.mock
def test_style_trimmed(tmp_path):
    respx.post(f"{URL}/api/chat").mock(return_value=reply("a" * 500, GOOD))
    assert len(run({"idea": "x", "kind": "song"}, tmp_path)["style"]) <= 200


@respx.mock
def test_instrumental_has_empty_lyrics_without_validation(tmp_path):
    respx.post(f"{URL}/api/chat").mock(return_value=reply("ambient, piano", "ignored"))
    out = run({"idea": "x", "kind": "instrumental"}, tmp_path)
    assert out["lyrics"] == "" and out["style"] == "ambient, piano"


@respx.mock
def test_rewrite_includes_previous_and_instruction(tmp_path):
    route = respx.post(f"{URL}/api/chat").mock(return_value=reply("pop", GOOD))
    run({"idea": "x", "kind": "song", "previous_lyrics": "OLDLINE", "instruction": "make it sadder"}, tmp_path)
    text = json.dumps(json.loads(route.calls[0].request.content)["messages"])
    assert "OLDLINE" in text and "make it sadder" in text


@respx.mock
def test_unload_sends_keep_alive_zero_no_prompt():
    route = respx.post(f"{URL}/api/generate").mock(return_value=httpx.Response(200, json={}))
    TextBackend().unload()
    body = json.loads(route.calls[0].request.content)
    assert body == {"model": "qwen3.5:9b", "keep_alive": 0}


@pytest.mark.live
def test_live_ollama_smoke(tmp_path):
    out = run({"idea": "a lighthouse keeper waiting for a letter", "kind": "song"}, tmp_path)
    print("STYLE:", out["style"]); print(out["lyrics"])
    assert "[verse]" in out["lyrics"] and "[chorus]" in out["lyrics"]
