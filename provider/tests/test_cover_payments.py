"""Paying for one cover option: hold invoice for sha256(K), settle (revealing K) once held."""
import asyncio
import hashlib
import time
from pathlib import Path

import pytest
from test_covers import COVER_PRICE, _cover_env, _covers
from test_covers import _ready_set as _ready_song_and_set

from mucelent_provider import crypto, service
from mucelent_provider.fiber_rpc import FiberRpcError


@pytest.fixture
def cenv(tmp_path):
    return _cover_env(tmp_path)


async def _ready_set(env) -> str:
    """A settled song with a ready cover set; the fake node's logs then hold only cover calls."""
    rid = await _ready_song_and_set(env)
    env.rpc.created.clear()
    env.rpc.settled.clear()
    env.rpc.cancelled.clear()
    return rid


async def _invoice(env, rid, idx, headers=None):
    return await env.client.post(f"/requests/{rid}/covers/{idx}/invoice", headers=headers)


async def _invoiced(env, rid, idx=0, headers=None) -> dict:
    r = await _invoice(env, rid, idx, headers)
    assert r.status_code == 200, r.text
    return r.json()


def _row(env, rid, idx=0):
    return env.svc.covers.store.get(rid, idx)


def _blob(env, rid, idx=0) -> Path:
    return Path(env.cfg.data_dir) / f"{rid}-c{idx}.muc"


def _plain(env, rid, idx=0) -> bytes:
    return Path(_row(env, rid, idx).plain_path).read_bytes()


async def test_invoice_for_ready_cover_is_a_hold_invoice_for_price_and_hash_of_k(cenv):
    rid = await _ready_set(cenv)
    body = await _invoiced(cenv, rid, 2)
    assert set(body) == {"invoice_address", "payment_hash", "amount_shannons"}
    assert body["amount_shannons"] == COVER_PRICE
    made = cenv.rpc.created[-1]
    assert made["amount_shannons"] == COVER_PRICE
    assert made["payment_hash"] == body["payment_hash"]
    assert made["expiry_s"] == service.INVOICE_EXPIRY_S == 600
    assert body["invoice_address"] == "fibt1" + body["payment_hash"][2:18]
    k = cenv.svc.covers.store.key(rid, 2)
    assert body["payment_hash"] == "0x" + hashlib.sha256(k).hexdigest()
    # the blob is on disk, under K, holding the full-size image
    assert crypto.decrypt_song(k, _blob(cenv, rid, 2).read_bytes()) == _plain(cenv, rid, 2)
    item = (await _covers(cenv, rid))["items"][2]
    assert item["state"] == "invoiced" and item["payment_hash"] == body["payment_hash"]
    assert item["blob_url"].endswith(f"/files/{rid}-c2.muc")
    got = await cenv.client.get(f"/files/{rid}-c2.muc")
    assert got.status_code == 200 and got.content == _blob(cenv, rid, 2).read_bytes()
    # the others are untouched
    assert [c.state for c in cenv.svc.covers.store.covers(rid)] == [
        "ready", "ready", "invoiced", "ready"]


async def test_invoice_response_and_view_never_contain_k(cenv):
    rid = await _ready_set(cenv)
    r = await _invoice(cenv, rid, 0)
    k = cenv.svc.covers.store.key(rid, 0).hex()
    texts = [r.text, (await cenv.client.get(f"/requests/{rid}")).text,
             (await _invoice(cenv, rid, 0)).text]
    cenv.rpc.invoices[r.json()["payment_hash"]] = "Received"
    await cenv.svc.tick()
    assert _row(cenv, rid).state == "settled"
    texts.append((await cenv.client.get(f"/requests/{rid}")).text)
    for t in texts:
        assert k not in t.lower()


async def test_second_call_returns_the_same_open_invoice(cenv):
    rid = await _ready_set(cenv)
    first = await _invoiced(cenv, rid, 1)
    blob = _blob(cenv, rid, 1).read_bytes()
    again = await _invoiced(cenv, rid, 1)
    assert again == first
    assert len(cenv.rpc.created) == 1
    assert _blob(cenv, rid, 1).read_bytes() == blob  # not re-encrypted under another key


async def test_two_concurrent_calls_make_one_invoice(cenv):
    rid = await _ready_set(cenv)
    a, b = await asyncio.gather(_invoice(cenv, rid, 3), _invoice(cenv, rid, 3))
    assert a.status_code == b.status_code == 200, (a.text, b.text)
    assert a.json() == b.json()
    assert len(cenv.rpc.created) == 1
    k = cenv.svc.covers.store.key(rid, 3)
    assert crypto.payment_hash(k) == a.json()["payment_hash"]
    assert crypto.decrypt_song(k, _blob(cenv, rid, 3).read_bytes()) == _plain(cenv, rid, 3)


async def test_held_payment_settles_on_next_tick_and_blob_decrypts_with_k(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    await cenv.svc.tick()  # Open: nothing happens
    assert cenv.rpc.settled == [] and _row(cenv, rid).state == "invoiced"
    cenv.rpc.invoices[ph] = "Received"
    await cenv.svc.tick()
    [(hash_, k)] = cenv.rpc.settled
    assert hash_ == ph and crypto.payment_hash(k) == ph
    item = (await _covers(cenv, rid))["items"][0]
    assert item["state"] == "settled" and item["payment_hash"] == ph
    blob = (await cenv.client.get(f"/files/{rid}-c0.muc")).content
    assert crypto.decrypt_song(k, blob) == _plain(cenv, rid)
    await cenv.svc.tick()
    assert len(cenv.rpc.settled) == 1  # settled once


async def test_paid_status_after_restart_marks_settled(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    cenv.rpc.invoices[ph] = "Paid"  # settled, then the process died before recording it
    cenv.build()
    cenv.svc.requeue_on_startup()
    await cenv.svc.tick()
    assert _row(cenv, rid).state == "settled"
    assert cenv.rpc.settled == [] and cenv.rpc.cancelled == []


async def test_held_payment_after_restart_settles_from_sqlite(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 1))["payment_hash"]
    cenv.rpc.invoices[ph] = "Received"
    cenv.build()  # nothing in memory survives
    cenv.svc.requeue_on_startup()
    await cenv.svc.tick()
    [(hash_, k)] = cenv.rpc.settled
    assert hash_ == ph and crypto.decrypt_song(k, _blob(cenv, rid, 1).read_bytes())
    assert _row(cenv, rid, 1).state == "settled"


@pytest.mark.parametrize("ended", ["Expired", "Cancelled"])
async def test_expired_invoice_returns_to_ready_and_next_invoice_has_new_hash_and_new_blob(
        cenv, ended):
    rid = await _ready_set(cenv)
    old = await _invoiced(cenv, rid, 0)
    old_k = cenv.svc.covers.store.key(rid, 0)
    cenv.rpc.invoices[old["payment_hash"]] = ended
    await cenv.svc.tick()
    row = _row(cenv, rid)
    assert row.state == "ready" and row.payment_hash is None and row.blob_path is None
    assert not _blob(cenv, rid).exists()  # no stale blob left behind
    item = (await _covers(cenv, rid))["items"][0]
    assert item == {**item, "state": "ready", "payment_hash": None, "blob_url": None}
    new = await _invoiced(cenv, rid, 0)
    assert new["payment_hash"] != old["payment_hash"]
    assert new["invoice_address"] != old["invoice_address"]
    new_k = cenv.svc.covers.store.key(rid, 0)
    assert new_k != old_k
    blob = _blob(cenv, rid).read_bytes()
    with pytest.raises(crypto.BadBlob):
        crypto.decrypt_song(old_k, blob)
    assert crypto.decrypt_song(new_k, blob) == _plain(cenv, rid)
    assert cenv.rpc.settled == []


async def test_three_failed_settles_cancel_and_return_to_ready(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    cenv.rpc.invoices[ph] = "Received"
    cenv.rpc.fail = {"settle"}
    for n in (1, 2):
        await cenv.svc.tick()
        assert _row(cenv, rid).state == "invoiced" and _row(cenv, rid).settle_failures == n
        assert cenv.rpc.cancelled == []
    await cenv.svc.tick()
    assert cenv.rpc.cancelled == [ph]
    assert _row(cenv, rid).state == "ready" and not _blob(cenv, rid).exists()
    assert cenv.rpc.settled == []


async def test_cancel_after_failed_settles_is_retried_until_the_node_takes_it(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    cenv.rpc.invoices[ph] = "Received"
    cenv.rpc.fail = {"settle", "cancel"}
    for _ in range(4):
        await cenv.svc.tick()
    assert _row(cenv, rid).state == "invoiced"  # K kept until the hold is released
    cenv.rpc.fail = {"settle"}
    await cenv.svc.tick()
    assert cenv.rpc.cancelled == [ph] and _row(cenv, rid).state == "ready"
    assert cenv.rpc.settled == []


async def test_settle_that_reached_the_node_is_recorded_as_settled(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    cenv.rpc.invoices[ph] = "Received"

    async def lost_reply(payment_hash, preimage):
        cenv.rpc.invoices[payment_hash] = "Paid"
        raise FiberRpcError(-1, "transport failure calling settle_invoice: timeout")

    cenv.rpc.settle = lost_reply
    await cenv.svc.tick()
    assert _row(cenv, rid).state == "settled" and cenv.rpc.cancelled == []


async def test_blob_that_k_cannot_open_is_never_settled(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    _blob(cenv, rid).write_bytes(crypto.encrypt_song(crypto.new_key(), b"other"))
    cenv.rpc.invoices[ph] = "Received"
    await cenv.svc.tick()
    assert cenv.rpc.settled == []
    assert cenv.rpc.cancelled == [ph]  # the held payment goes back to the payer
    assert _row(cenv, rid).state == "ready"


async def test_node_failure_on_invoice_leaves_cover_ready(cenv):
    rid = await _ready_set(cenv)
    cenv.rpc.fail = {"new_hold_invoice"}
    r = await _invoice(cenv, rid, 0)
    assert r.status_code == 502 and r.json() == {"reason": "fiber_unavailable"}
    row = _row(cenv, rid)
    assert row.state == "ready" and row.payment_hash is None
    with pytest.raises(KeyError):
        cenv.svc.covers.store.key(rid, 0)
    assert len(cenv.rpc.cancelled) == 1  # best effort, in case it was made after all
    assert not _blob(cenv, rid).exists()
    assert cenv.svc.open_invoices_of("127.0.0.1") == 0
    cenv.rpc.fail = set()
    body = await _invoiced(cenv, rid, 0)
    assert body["payment_hash"] != cenv.rpc.cancelled[0]


async def test_invoice_lost_between_storing_k_and_the_node_is_made_on_the_next_call(cenv):
    rid = await _ready_set(cenv)
    store = cenv.svc.covers.store
    k = crypto.new_key()  # a crash right after the row took K: no invoice on the node yet
    blob = _blob(cenv, rid)
    blob.write_bytes(crypto.encrypt_song(k, _plain(cenv, rid)))
    store.set_invoice(rid, 0, k, crypto.payment_hash(k), blob)
    cenv.build()
    body = await _invoiced(cenv, rid, 0)
    assert body["payment_hash"] == crypto.payment_hash(k)
    assert [c["payment_hash"] for c in cenv.rpc.created] == [body["payment_hash"]]
    assert (await _invoiced(cenv, rid, 0)) == body
    assert len(cenv.rpc.created) == 1


async def test_unknown_invoice_goes_back_to_ready_once_stale(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    del cenv.rpc.invoices[ph]  # the node lost it
    await cenv.svc.tick()
    assert _row(cenv, rid).state == "invoiced"
    cenv.svc.covers._wall = lambda: time.time() + service.STALE_INVOICE_S + 1
    await cenv.svc.tick()
    assert _row(cenv, rid).state == "ready" and not _blob(cenv, rid).exists()


async def test_settled_cover_cannot_be_invoiced_again(cenv):
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    cenv.rpc.invoices[ph] = "Received"
    await cenv.svc.tick()
    r = await _invoice(cenv, rid, 0)
    assert r.status_code == 409 and r.json() == {"reason": "not_ready"}
    assert len(cenv.rpc.created) == 1
    assert (await _invoice(cenv, rid, 1)).status_code == 200  # another option still can be


async def test_index_out_of_range_or_unsettled_request_is_refused(cenv, tmp_path):
    rid = await _ready_set(cenv)
    for bad in ("4", "-1", "01", "a", "9"):
        r = await _invoice(cenv, rid, bad)
        assert r.status_code == 404 and r.json() == {"reason": "not_found"}, bad
    r = await _invoice(cenv, "0" * 32, 0)
    assert r.status_code == 404 and r.json() == {"reason": "not_found"}
    assert (await cenv.client.post("/requests/../covers/0/invoice")).status_code == 404
    unsettled = await cenv.create()
    r = await _invoice(cenv, unsettled["id"], 0)
    assert r.status_code == 409 and r.json() == {"reason": "not_ready"}
    making = await cenv.settled_request()
    cenv.broker.cover_hold = True
    assert (await cenv.client.post(f"/requests/{making['id']}/covers")).status_code == 200
    r = await _invoice(cenv, making["id"], 0)
    assert r.status_code == 409 and r.json() == {"reason": "not_ready"}
    assert all(c["amount_shannons"] != COVER_PRICE for c in cenv.rpc.created)  # no cover invoice
    # covers off: not found
    cenv.cfg.cover_price_shannons = 0
    r = await _invoice(cenv, rid, 0)
    assert r.status_code == 404 and r.json() == {"reason": "not_found"}


async def test_open_cover_invoices_count_toward_per_ip_and_global_caps(cenv):
    rid = await _ready_set(cenv)  # its song invoice is paid: nothing open
    assert cenv.cfg.max_open_invoices_per_ip == 2
    await _invoiced(cenv, rid, 0)
    await _invoiced(cenv, rid, 1)
    assert cenv.svc.open_invoices_of("127.0.0.1") == 2
    r = await _invoice(cenv, rid, 2)
    assert r.status_code == 429 and r.json() == {"reason": "open_limit"}
    assert _row(cenv, rid, 2).state == "ready" and not _blob(cenv, rid, 2).exists()
    # the song-request path counts the open covers too
    body = {"idea": "x", "kind": "song", "lyrics": "", "style": "lofi"}
    r = await cenv.client.post("/requests", json=body)
    assert r.status_code == 429 and r.json() == {"reason": "open_limit"}
    # a repeat for an already open cover is not a new invoice
    assert (await _invoice(cenv, rid, 1)).status_code == 200
    # another client may; the global cap then stops everyone
    cenv.cfg.max_open_invoices = 3
    other = {"cf-connecting-ip": "203.0.113.9"}
    await _invoiced(cenv, rid, 2, headers=other)
    r = await _invoice(cenv, rid, 3, headers={"cf-connecting-ip": "203.0.113.10"})
    assert r.status_code == 429 and r.json() == {"reason": "too_many_open"}
    r = await cenv.client.post("/requests", json=body, headers={"cf-connecting-ip": "198.51.100.1"})
    assert r.status_code == 429 and r.json() == {"reason": "too_many_open"}
    # once a cover invoice is settled it no longer counts
    cenv.rpc.invoices[_row(cenv, rid, 0).payment_hash] = "Received"
    await cenv.svc.tick()
    assert cenv.svc.open_invoices_of("127.0.0.1") == 1
    assert (await _invoice(cenv, rid, 3)).status_code == 200


async def test_k_is_redacted_from_logged_settle_errors(cenv, caplog):
    caplog.set_level("DEBUG")
    rid = await _ready_set(cenv)
    ph = (await _invoiced(cenv, rid, 0))["payment_hash"]
    k = cenv.svc.covers.store.key(rid, 0)
    cenv.rpc.invoices[ph] = "Received"

    async def echoing(payment_hash, preimage):
        raise FiberRpcError(-1, f"rejected preimage 0x{preimage.hex()} ({preimage.hex().upper()})")

    cenv.rpc.settle = echoing
    for _ in range(3):
        await cenv.svc.tick()
    assert "settle" in caplog.text and "<redacted>" in caplog.text
    assert k.hex() not in caplog.text.lower() and repr(k) not in caplog.text


async def test_k_hash_and_blob_are_stored_before_the_node_is_asked(cenv):
    rid = await _ready_set(cenv)
    seen = {}
    real = cenv.rpc.new_hold_invoice

    async def checking(amount_shannons, payment_hash, description, expiry_s):
        row = _row(cenv, rid)
        k = cenv.svc.covers.store.key(rid, 0)  # a crash now must not lose K
        seen.update(state=row.state, hash_ok=crypto.payment_hash(k) == payment_hash,
                    stored_hash=row.payment_hash == payment_hash,
                    blob_ok=crypto.decrypt_song(k, _blob(cenv, rid).read_bytes())
                    == _plain(cenv, rid))
        return await real(amount_shannons, payment_hash, description, expiry_s)

    cenv.rpc.new_hold_invoice = checking
    await _invoiced(cenv, rid, 0)
    assert seen == {"state": "invoiced", "hash_ok": True, "stored_hash": True, "blob_ok": True}
