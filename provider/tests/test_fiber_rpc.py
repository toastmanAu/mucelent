import json
from pathlib import Path

import httpx
import pytest
import respx

from mucelent_provider.fiber_rpc import FiberRpc, FiberRpcError

FIX = Path(__file__).parent / "fixtures" / "fnn"
URL = "http://127.0.0.1:8251"
HASH = "0x" + "ab" * 32


def fx(name: str) -> dict:
    return json.loads((FIX / f"{name}.json").read_text())


def posted(route) -> dict:
    return json.loads(route.calls.last.request.content)


@respx.mock
async def test_new_hold_invoice_params_and_result():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=fx("new_invoice-hold")))
    addr = await FiberRpc(URL, None).new_hold_invoice(2_000_000_000, HASH, "song", 3600)
    assert addr == fx("new_invoice-hold")["result"]["invoice_address"]
    body = posted(route)
    assert body["method"] == "new_invoice"
    (params,) = body["params"]
    assert params == {
        "amount": "0x77359400",
        "currency": "Fibt",
        "payment_hash": HASH,
        "hash_algorithm": "sha256",
        "description": "song",
        "expiry": "0xe10",
    }
    assert "payment_preimage" not in params
    assert "final_expiry_delta" not in params


@respx.mock
@pytest.mark.parametrize("status", ["Open", "Received", "Paid", "Cancelled"])
async def test_invoice_status_fixtures(status):
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=fx(f"get_invoice-{status}")))
    assert await FiberRpc(URL, None).invoice_status(HASH) == status
    body = posted(route)
    assert body["method"] == "get_invoice"
    assert body["params"] == [{"payment_hash": HASH}]


@respx.mock
async def test_invoice_status_expired_derived():
    env = fx("get_invoice-Open")
    env["result"]["status"] = "Expired"
    respx.post(URL).mock(return_value=httpx.Response(200, json=env))
    assert await FiberRpc(URL, None).invoice_status(HASH) == "Expired"


@respx.mock
async def test_invoice_status_unknown_raises():
    env = fx("get_invoice-Open")
    env["result"]["status"] = "Weird"
    respx.post(URL).mock(return_value=httpx.Response(200, json=env))
    with pytest.raises(FiberRpcError):
        await FiberRpc(URL, None).invoice_status(HASH)


@respx.mock
async def test_invoice_status_missing_raises():
    respx.post(URL).mock(return_value=httpx.Response(200, json=fx("new_invoice-hold")))
    with pytest.raises(FiberRpcError):
        await FiberRpc(URL, None).invoice_status(HASH)


@respx.mock
async def test_rpc_error_raises():
    err = {"jsonrpc": "2.0", "id": 1, "error": {"code": -32000, "message": "invoice not found"}}
    respx.post(URL).mock(return_value=httpx.Response(200, json=err))
    with pytest.raises(FiberRpcError) as ei:
        await FiberRpc(URL, None).cancel(HASH)
    assert ei.value.code == -32000
    assert ei.value.message == "invoice not found"


@respx.mock
async def test_settle_posts_prefixed_preimage():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=fx("settle_invoice-ok")))
    k = bytes(range(32))
    assert await FiberRpc(URL, None).settle(HASH, k) is None
    body = posted(route)
    assert body["method"] == "settle_invoice"
    assert body["params"] == [{"payment_hash": HASH, "payment_preimage": "0x" + k.hex()}]


@respx.mock
async def test_cancel_posts_hash():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=fx("cancel_invoice-Cancelled")))
    assert await FiberRpc(URL, None).cancel(HASH) is None
    body = posted(route)
    assert body["method"] == "cancel_invoice"
    assert body["params"] == [{"payment_hash": HASH}]


@respx.mock
async def test_node_info():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=fx("node_info-testnet")))
    info = await FiberRpc(URL, None).node_info()
    assert info["version"] == "0.11.0-rc2"
    assert posted(route)["params"] == []


@respx.mock
async def test_bearer_header_only_when_token():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=fx("node_info-testnet")))
    await FiberRpc(URL, "tok").node_info()
    assert route.calls.last.request.headers["authorization"] == "Bearer tok"
    await FiberRpc(URL, None).node_info()
    assert "authorization" not in route.calls.last.request.headers


@respx.mock
async def test_http_failure_raises_fiber_error():
    respx.post(URL).mock(return_value=httpx.Response(500, text="boom"))
    with pytest.raises(FiberRpcError):
        await FiberRpc(URL, None).node_info()


@respx.mock
async def test_error_reply_is_answered_transport_failure_is_not():
    respx.post(URL).mock(return_value=httpx.Response(
        200, json={"jsonrpc": "2.0", "id": 1, "error": {"code": -32000, "message": "not found"}}))
    with pytest.raises(FiberRpcError) as answered:
        await FiberRpc(URL, None).invoice_status(HASH)
    assert answered.value.answered is True and answered.value.code == -32000
    respx.post(URL).mock(side_effect=httpx.ConnectError("refused"))
    with pytest.raises(FiberRpcError) as down:
        await FiberRpc(URL, None).invoice_status(HASH)
    assert down.value.answered is False
    respx.post(URL).mock(return_value=httpx.Response(200, json={"jsonrpc": "2.0", "id": 1}))
    with pytest.raises(FiberRpcError) as malformed:  # not a reply about the invoice
        await FiberRpc(URL, None).invoice_status(HASH)
    assert malformed.value.answered is False
