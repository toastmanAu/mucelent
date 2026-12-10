#!/usr/bin/env python3
"""Hold-invoice spike helper for an fnn node.

Run: uv run --with httpx scripts/spike/provider.py <cmd> <node> [args]
  invoice <node> <amount_ckb>   generate K, create hold invoice (payment_hash = sha256(K))
  status  <node> <hash>         get_invoice
  settle  <node> <hash>         settle_invoice with the stored K
  cancel  <node> <hash>         cancel_invoice
  info    <node>                node_info
<node> is provider-a | provider-b (RPC ports 8250 / 8251) or a full http:// URL.
Every raw JSON-RPC response is printed and saved to provider/tests/fixtures/fnn/<method>-<tag>.json.
K values are stored in scripts/spike/.spike-secrets.json (gitignored), never committed.
"""
import hashlib, json, os, secrets, sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "provider" / "tests" / "fixtures" / "fnn"
SECRETS = Path(__file__).resolve().parent / ".spike-secrets.json"
NODES = {"provider-a": "http://127.0.0.1:8250", "provider-b": "http://127.0.0.1:8251"}


def rpc(node: str, method: str, params: list, tag: str | None = None):
    url = NODES.get(node, node)
    r = httpx.post(url, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, timeout=30)
    body = r.json()
    print(json.dumps(body, indent=2))
    if tag is None:
        res = body.get("result") or {}
        tag = res.get("status") if isinstance(res, dict) and res.get("status") else ("ok" if "result" in body else "error")
    FIXTURES.mkdir(parents=True, exist_ok=True)
    (FIXTURES / f"{method}-{tag}.json").write_text(json.dumps(body, indent=2) + "\n")
    return body


def load_secrets() -> dict:
    return json.loads(SECRETS.read_text()) if SECRETS.exists() else {}


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__)
        return 2
    cmd, node = argv[1], argv[2]
    if cmd == "invoice":
        ckb = float(argv[3]) if len(argv) > 3 else 20
        k = secrets.token_bytes(32)
        h = "0x" + hashlib.sha256(k).hexdigest()
        store = load_secrets()
        store[h] = "0x" + k.hex()  # store BEFORE creating the invoice so K is never lost
        SECRETS.write_text(json.dumps(store, indent=2))
        os.chmod(SECRETS, 0o600)
        params = [{
            "amount": hex(int(ckb * 100_000_000)),
            "currency": "Fibt",
            "payment_hash": h,
            "hash_algorithm": "sha256",
            "description": "mucelent spike hold invoice",
            "expiry": "0xe10",
        }]
        body = rpc(node, "new_invoice", params, tag="hold")
        print(f"\npayment_hash={h}", file=sys.stderr)
    elif cmd == "status":
        rpc(node, "get_invoice", [{"payment_hash": argv[3]}])
    elif cmd == "settle":
        k = load_secrets().get(argv[3])
        if not k:
            print("no stored K for that hash", file=sys.stderr)
            return 1
        rpc(node, "settle_invoice", [{"payment_hash": argv[3], "payment_preimage": k}], tag="ok")
    elif cmd == "cancel":
        rpc(node, "cancel_invoice", [{"payment_hash": argv[3]}])
    elif cmd == "info":
        rpc(node, "node_info", [], tag="testnet")
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
