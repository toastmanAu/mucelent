"""Async JSON-RPC client for a Fiber `fnn` node (hold-invoice subset)."""
from __future__ import annotations

from typing import Any, Literal, get_args

import httpx

InvoiceStatus = Literal["Open", "Received", "Paid", "Cancelled", "Expired"]
_STATUSES = frozenset(get_args(InvoiceStatus))


class FiberRpcError(Exception):
    """`answered` is True only for a JSON-RPC error reply: the node was reached and refused.
    A transport failure, timeout or malformed response leaves it False."""

    def __init__(self, code: int, message: str, *, answered: bool = False):
        super().__init__(f"fnn RPC error {code}: {message}")
        self.code = code
        self.message = message
        self.answered = answered


def says_no_such_invoice(e: FiberRpcError) -> bool:
    """True only for the node's own reply that it has no invoice for the hash. Measured on fnn
    v0.11.0-rc2 (get_invoice and cancel_invoice with an unknown hash): code -32000, message
    "invoice not found". The code is generic, so the message decides. Any other answered error
    (an internal error, a node still starting) is not proof that the invoice is gone."""
    return e.answered and "invoice not found" in e.message.lower()


class FiberRpc:
    def __init__(self, url: str, token: str | None = None, timeout: float = 30.0):
        self._url = url
        self._headers = {"Authorization": f"Bearer {token}"} if token else {}
        self._timeout = timeout

    async def _call(self, method: str, params: list[Any]) -> Any:
        payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        try:
            async with httpx.AsyncClient(timeout=self._timeout) as client:
                resp = await client.post(self._url, json=payload, headers=self._headers)
                resp.raise_for_status()
                body = resp.json()
        except (httpx.HTTPError, ValueError) as e:
            raise FiberRpcError(-1, f"transport failure calling {method}: {e}") from e
        if not isinstance(body, dict):
            raise FiberRpcError(-1, f"malformed response to {method}")
        err = body.get("error")
        if err is not None:
            raise FiberRpcError(int(err.get("code", -1)), str(err.get("message", "")),
                                answered=True)
        if "result" not in body:
            raise FiberRpcError(-1, f"response to {method} has no result")
        return body["result"]

    async def new_hold_invoice(
        self, amount_shannons: int, payment_hash: str, description: str, expiry_s: int
    ) -> str:
        # Hold invoice: we supply payment_hash and never send payment_preimage.
        result = await self._call(
            "new_invoice",
            [{
                "amount": hex(amount_shannons),
                "currency": "Fibt",
                "payment_hash": payment_hash,
                "hash_algorithm": "sha256",
                "description": description,
                "expiry": hex(expiry_s),
            }],
        )
        addr = result.get("invoice_address") if isinstance(result, dict) else None
        if not isinstance(addr, str):
            raise FiberRpcError(-1, "new_invoice result lacks invoice_address")
        return addr

    async def invoice_status(self, payment_hash: str) -> InvoiceStatus:
        result = await self._call("get_invoice", [{"payment_hash": payment_hash}])
        status = result.get("status") if isinstance(result, dict) else None
        if status not in _STATUSES:
            raise FiberRpcError(-1, f"unknown invoice status: {status!r}")
        return status  # type: ignore[return-value]

    async def settle(self, payment_hash: str, preimage: bytes) -> None:
        await self._call(
            "settle_invoice",
            [{"payment_hash": payment_hash, "payment_preimage": "0x" + preimage.hex()}],
        )

    async def cancel(self, payment_hash: str) -> None:
        await self._call("cancel_invoice", [{"payment_hash": payment_hash}])

    async def node_info(self) -> dict:
        return await self._call("node_info", [])
