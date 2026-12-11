import dataclasses

import pytest

from mucelent_provider import crypto
from mucelent_provider.cover_store import Cover, CoverStore, SetExists, SetFailedFinal
from mucelent_provider.store import IllegalTransition, NotFound, Store

RID = "a" * 32


@pytest.fixture
def cs(tmp_path):
    Store(tmp_path / "s.db")  # the covers tables live in the provider's own database file
    return CoverStore(tmp_path / "s.db")


def _ready_all(cs, rid=RID):
    for i in range(4):
        cs.mark_ready(rid, i, f"/d/{rid}-c{i}-preview.jpg", f"/w/{rid}-c{i}.png")


def _invoice(cs, idx, rid=RID):
    k = crypto.new_key()
    cs.set_invoice(rid, idx, k, crypto.payment_hash(k), f"/d/{rid}-c{idx}.muc")
    return k


def test_start_set_once_then_exists(cs):
    assert cs.set_state(RID) == "none"
    assert cs.covers(RID) == []
    assert cs.start_set(RID) == 1
    assert cs.set_state(RID) == "making"
    assert [(c.index, c.state) for c in cs.covers(RID)] == [(i, "pending") for i in range(4)]
    with pytest.raises(SetExists):
        cs.start_set(RID)
    _ready_all(cs)
    assert cs.set_state(RID) == "ready"
    with pytest.raises(SetExists):
        cs.start_set(RID)


def test_set_becomes_ready_only_when_all_four_are(cs):
    cs.start_set(RID)
    for i in range(3):
        cs.mark_ready(RID, i, f"p{i}", f"q{i}")
        assert cs.set_state(RID) == "making"
    cs.mark_ready(RID, 3, "p3", "q3")
    assert cs.set_state(RID) == "ready"
    c = cs.get(RID, 2)
    assert (c.state, c.preview_path, c.plain_path, c.payment_hash) == ("ready", "p2", "q2", None)


def test_failed_set_allows_one_retry_then_final(cs):
    cs.start_set(RID)
    cs.mark_set_failed(RID)
    assert cs.set_state(RID) == "failed"
    assert {c.state for c in cs.covers(RID)} == {"failed"}
    assert cs.start_set(RID) == 2
    assert cs.set_state(RID) == "making"
    assert {c.state for c in cs.covers(RID)} == {"pending"}
    cs.mark_set_failed(RID)
    assert cs.set_state(RID) == "unavailable"
    with pytest.raises(SetFailedFinal):
        cs.start_set(RID)
    with pytest.raises(IllegalTransition):  # only a set being made can fail
        cs.mark_set_failed(RID)


def test_undo_start_gives_the_attempt_back(cs):
    assert cs.start_set(RID) == 1
    cs.undo_start(RID)
    assert cs.set_state(RID) == "none" and cs.covers(RID) == []
    cs.start_set(RID)
    cs.mark_set_failed(RID)
    assert cs.start_set(RID) == 2
    cs.undo_start(RID)
    assert cs.set_state(RID) == "failed"
    assert cs.start_set(RID) == 2


def test_retry_never_replaces_invoiced_or_settled_rows(cs):
    cs.start_set(RID)
    cs.mark_ready(RID, 0, "p0", "q0")
    cs.mark_ready(RID, 1, "p1", "q1")
    k0 = _invoice(cs, 0)
    _invoice(cs, 1)
    cs.transition(RID, 1, "settled")
    cs.mark_set_failed(RID)  # the render of 2 and 3 failed
    before = {i: cs.get(RID, i) for i in (0, 1)}
    assert [c.state for c in cs.covers(RID)] == ["invoiced", "settled", "failed", "failed"]
    assert cs.start_set(RID) == 2
    assert [c.state for c in cs.covers(RID)] == ["invoiced", "settled", "pending", "pending"]
    for i in range(4):  # the retry's render: only pending rows take the new images
        assert cs.mark_ready(RID, i, f"new{i}", f"newq{i}") is (i >= 2)
    assert {i: cs.get(RID, i) for i in (0, 1)} == before
    assert cs.key(RID, 0) == k0
    assert cs.set_state(RID) == "ready"
    cs.transition(RID, 0, "ready")  # never reaches back into a settled row
    assert cs.get(RID, 1).state == "settled"


def test_cover_dataclass_has_no_key(cs):
    names = {f.name for f in dataclasses.fields(Cover)}
    assert "k" not in names and not any("key" in n for n in names)
    cs.start_set(RID)
    _ready_all(cs)
    k = _invoice(cs, 0)
    c = cs.get(RID, 0)
    assert k.hex() not in repr(c) and k.hex() not in repr(cs.covers(RID))
    assert k not in dataclasses.astuple(c)
    assert repr(cs) == "CoverStore()"


def test_set_invoice_then_key_round_trip(cs):
    cs.start_set(RID)
    _ready_all(cs)
    with pytest.raises(KeyError):
        cs.key(RID, 0)
    k = crypto.new_key()
    ph = crypto.payment_hash(k)
    cs.set_invoice(RID, 0, k, ph, "/d/blob.muc", invoice_address="fibt1abc")
    assert cs.key(RID, 0) == k
    c = cs.get(RID, 0)
    assert (c.state, c.payment_hash, c.blob_path, c.invoice_address) == (
        "invoiced", ph, "/d/blob.muc", "fibt1abc")
    assert c.invoiced_at is not None and c.settle_failures == 0
    cs.set_invoice_address(RID, 0, "fibt1new")
    assert cs.get(RID, 0).invoice_address == "fibt1new"
    with pytest.raises(IllegalTransition):  # already invoiced
        _invoice(cs, 0)
    with pytest.raises(ValueError):  # the hash must be the key's
        cs.set_invoice(RID, 1, k, "0x" + "00" * 32, "/d/b.muc")
    assert cs.get(RID, 1).state == "ready"
    assert [c.index for c in cs.list_in({"invoiced"})] == [0]
    assert cs.bump_settle_failures(RID, 0) == 1
    assert cs.bump_settle_failures(RID, 0) == 2


def test_back_to_ready_forgets_the_old_invoice(cs):
    cs.start_set(RID)
    _ready_all(cs)
    _invoice(cs, 0)
    cs.bump_settle_failures(RID, 0)
    cs.transition(RID, 0, "ready")
    c = cs.get(RID, 0)
    assert (c.state, c.payment_hash, c.blob_path, c.invoice_address, c.settle_failures) == (
        "ready", None, None, None, 0)
    assert c.preview_path is not None and c.plain_path is not None
    with pytest.raises(KeyError):
        cs.key(RID, 0)
    k2 = _invoice(cs, 0)  # a fresh K and hash for the next invoice
    assert cs.key(RID, 0) == k2


def test_transitions_are_checked(cs):
    cs.start_set(RID)
    with pytest.raises(IllegalTransition):
        cs.transition(RID, 0, "settled")  # pending
    _ready_all(cs)
    with pytest.raises(IllegalTransition):
        cs.transition(RID, 0, "settled")  # ready, never invoiced
    with pytest.raises(NotFound):
        cs.get(RID, 4)
    with pytest.raises(NotFound):
        cs.get("b" * 32, 0)


def test_survives_reopen(tmp_path):
    p = tmp_path / "s.db"
    cs = CoverStore(p)
    cs.start_set(RID)
    _ready_all(cs)
    k = _invoice(cs, 2)
    cs.close()
    cs2 = CoverStore(p)
    assert cs2.set_state(RID) == "ready"
    assert cs2.key(RID, 2) == k
