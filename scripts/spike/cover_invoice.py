#!/usr/bin/env python3
"""Cover art spike: two 2 CKB hold invoices on provider-b, paid from the listener fnn.

For each of two rounds: pick a fresh key K, ask provider-b (RPC 127.0.0.1:8251) for a 2 CKB hold
invoice on sha256(K), pay it from the listener fnn (RPC 127.0.0.1:8252, the "Bring-your-own node"
fixture in docs/operating.md), wait for the invoice to read Received, settle it with K, and wait
for the listener's get_payment to read Success with a preimage equal to K. At the end, query both
payments again and check that both preimages are still returned.

Only payment hashes are printed; K never is, and K is redacted from any error text.
If the listener fnn is not running, it is started with ops/fnn/run.sh and stopped by PID at the end.

Usage: python3 scripts/spike/cover_invoice.py
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

PROVIDER_RPC = "http://127.0.0.1:8251"
LISTENER_RPC = "http://127.0.0.1:8252"
AMOUNT_SHANNONS = 200_000_000  # 2 CKB, the cover price default
INVOICE_EXPIRY_S = 600
REPO = Path(__file__).resolve().parents[2]
LISTENER_DIR = Path.home() / ".local/share/mucelent/fnn/listener"

_secrets: list[bytes] = []  # every K made so far, for redaction


def redact(text: str) -> str:
    for k in _secrets:
        text = text.replace(k.hex(), "<K>")
    return text


class RpcError(Exception):
    pass


def rpc(url: str, method: str, params: list) -> object:
    token = os.environ.get("MUCELENT_FNN_TOKEN") if url == PROVIDER_RPC else None
    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            reply = json.load(resp)
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise RpcError(redact(f"{method} at {url}: {e}")) from None
    if reply.get("error") is not None:
        raise RpcError(redact(f"{method} at {url}: {reply['error']}"))
    return reply.get("result")


def wait_for(what: str, check, timeout_s: float, every_s: float = 1.0):
    deadline = time.monotonic() + timeout_s
    while True:
        value = check()
        if value:
            return value
        if time.monotonic() > deadline:
            raise TimeoutError(f"timed out after {timeout_s:.0f} s waiting for {what}")
        time.sleep(every_s)


def listener_up() -> bool:
    try:
        rpc(LISTENER_RPC, "node_info", [])
        return True
    except RpcError:
        return False


def start_listener() -> int:
    subprocess.run([str(REPO / "ops/fnn/run.sh"), "listener"], check=True, stdout=subprocess.DEVNULL)
    pid = int((LISTENER_DIR / "fnn.pid").read_text().strip())
    print(f"started listener fnn, pid {pid}")
    wait_for("listener RPC", listener_up, 120, every_s=2)
    return pid


def stop_listener(pid: int) -> None:
    os.kill(pid, signal.SIGTERM)
    for _ in range(60):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            print(f"stopped listener fnn, pid {pid}")
            return
        time.sleep(1)
    print(f"listener fnn pid {pid} still running after 60 s", file=sys.stderr)


def ready_channel_to(pubkey: str) -> dict | None:
    chans = rpc(LISTENER_RPC, "list_channels", [{"pubkey": pubkey}])["channels"]
    for c in chans:
        if c.get("state", {}).get("state_name") == "ChannelReady":
            return c
    return None


def payment_preimage(payment_hash: str) -> tuple[str, str | None]:
    p = rpc(LISTENER_RPC, "get_payment", [{"payment_hash": payment_hash}])
    return p.get("status"), p.get("payment_preimage")


def one_round(n: int) -> tuple[str, bytes]:
    k = secrets.token_bytes(32)
    _secrets.append(k)
    h = "0x" + hashlib.sha256(k).hexdigest()
    inv = rpc(PROVIDER_RPC, "new_invoice", [{
        "amount": hex(AMOUNT_SHANNONS),
        "currency": "Fibt",
        "payment_hash": h,
        "hash_algorithm": "sha256",
        "description": f"mucelent cover spike {n}",
        "expiry": hex(INVOICE_EXPIRY_S),
    }])
    print(f"round {n}: hold invoice for 2 CKB, payment hash {h}")
    t0 = time.monotonic()
    rpc(LISTENER_RPC, "send_payment", [{"invoice": inv["invoice_address"]}])

    def received():
        return rpc(PROVIDER_RPC, "get_invoice", [{"payment_hash": h}])["status"] == "Received"
    wait_for(f"round {n} invoice Received", received, 120)
    print(f"round {n}: invoice Received after {time.monotonic() - t0:.1f} s; settling")
    rpc(PROVIDER_RPC, "settle_invoice", [{"payment_hash": h, "payment_preimage": "0x" + k.hex()}])

    def succeeded():
        status, pre = payment_preimage(h)
        if status == "Failed":
            raise RuntimeError(f"round {n}: payment {h} failed")
        return status == "Success" and pre is not None
    wait_for(f"round {n} payment Success", succeeded, 120)
    _, pre = payment_preimage(h)
    if pre != "0x" + k.hex():
        raise RuntimeError(f"round {n}: listener's preimage for {h} is not K")
    status = rpc(PROVIDER_RPC, "get_invoice", [{"payment_hash": h}])["status"]
    print(f"round {n}: payment Success, preimage == K (checked, not printed); "
          f"invoice {status}; {time.monotonic() - t0:.1f} s from pay")
    return h, k


def main() -> int:
    provider_pub = rpc(PROVIDER_RPC, "node_info", [])["pubkey"]
    started_pid = None if listener_up() else start_listener()
    try:
        chan = wait_for("listener channel to provider-b ChannelReady",
                        lambda: ready_channel_to(provider_pub), 180, every_s=3)
        print(f"channel {chan['channel_id']}: local {int(chan['local_balance'], 16) / 1e8} CKB, "
              f"remote {int(chan['remote_balance'], 16) / 1e8} CKB")
        rounds = [one_round(1), one_round(2)]
        for h, k in rounds:
            status, pre = payment_preimage(h)
            if status != "Success" or pre != "0x" + k.hex():
                raise RuntimeError(f"re-check: {h} is {status}, preimage matches K: {pre == '0x' + k.hex()}")
        print("re-check: both payments Success, both preimages still returned and equal to their K")
        print("payment hashes:", " ".join(h for h, _ in rounds))
        return 0
    except Exception as e:  # noqa: BLE001  (report any failure, with K redacted)
        print(redact(f"FAILED: {e}"), file=sys.stderr)
        return 1
    finally:
        if started_pid is not None:
            stop_listener(started_pid)


if __name__ == "__main__":
    sys.exit(main())
