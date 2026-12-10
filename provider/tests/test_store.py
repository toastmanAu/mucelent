import pytest

from mucelent_provider import crypto
from mucelent_provider.store import (
    IllegalTransition,
    NoCredits,
    NotFound,
    NotSettled,
    Store,
)


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path / "s.db")


def _mk(store):
    return store.create("idea", "song", "la la", "pop")


def _settle(store, rid):
    for s in ("paid_held", "rendering", "ready", "settled"):
        store.transition(rid, s)


def test_happy_path_transitions(store):
    r = _mk(store)
    assert r.state == "invoiced"
    for s in ("paid_held", "rendering", "ready", "settled"):
        r = store.transition(r.id, s)
        assert r.state == s
    assert store.get(r.id).state == "settled"
    assert [x.id for x in store.list_in({"settled"})] == [r.id]
    # restart re-queue
    r2 = _mk(store)
    store.transition(r2.id, "paid_held")
    store.transition(r2.id, "rendering")
    assert store.transition(r2.id, "paid_held").state == "paid_held"


@pytest.mark.parametrize(
    "start,to",
    [("invoiced", "settled"), ("settled", "rendering"), ("invoiced", "rendering"),
     ("cancelled", "paid_held"), ("ready", "cancelled")],
)
def test_illegal_transition_raises(store, start, to):
    r = _mk(store)
    path = {"invoiced": [], "settled": ["paid_held", "rendering", "ready", "settled"],
            "cancelled": ["cancelled"], "ready": ["paid_held", "rendering", "ready"]}
    for s in path[start]:
        store.transition(r.id, s)
    with pytest.raises(IllegalTransition):
        store.transition(r.id, to)
    assert store.get(r.id).state == start


def test_credits_start_at_allowance_and_first_render_free(store):
    r = _mk(store)
    assert r.credits_left == 10
    store.attach_artifact(r.id, 0, "p.mp3", "b.bin", "c.mp3")
    assert store.get(r.id).credits_left == 10
    a = store.artifacts(r.id)
    assert (a[0].iteration, a[0].preview_path, a[0].blob_path, a[0].plain_path) == (
        0, "p.mp3", "b.bin", "c.mp3")


def test_spend_costs_from_config_and_never_negative(store):
    r = _mk(store)
    _settle(store, r.id)
    assert [store.spend(r.id, "song") for _ in range(3)] == [7, 4, 1]
    with pytest.raises(NoCredits):
        store.spend(r.id, "song")
    assert store.get(r.id).credits_left == 1
    assert store.spend(r.id, "lyrics") == 0


def test_spend_custom_costs_and_unknown_action(tmp_path):
    s = Store(tmp_path / "c.db", costs={"song": 5}, allowance=6)
    r = s.create("i", "song", "", "")
    _settle(s, r.id)
    assert s.spend(r.id, "song") == 1
    with pytest.raises(ValueError):
        s.spend(r.id, "nope")


def test_spend_only_after_settled(store):
    r = _mk(store)
    with pytest.raises(NotSettled):
        store.spend(r.id, "song")
    assert store.get(r.id).credits_left == 10
    assert issubclass(NotSettled, IllegalTransition)


def test_key_persists_across_store_reopen(tmp_path):
    p = tmp_path / "k.db"
    s = Store(p)
    r = _mk(s)
    k = crypto.new_key()
    s.set_key(r.id, k)
    s.close()
    s2 = Store(p)
    assert s2.key(r.id) == k
    got = s2.get(r.id)
    assert got.payment_hash == crypto.payment_hash(k)
    assert k.hex() not in repr(got) and k.hex() not in repr(s2)


def test_key_never_leaks_in_repr_or_errors(tmp_path):
    s = Store(tmp_path / "leak.db")
    k = bytes.fromhex("ab" * 32)
    r = _mk(s)
    s.set_key(r.id, k)
    texts = [repr(s.get(r.id)), repr(s), str(s.get(r.id))]

    def msg(fn, exc):
        with pytest.raises(exc) as ei:
            fn()
        return f"{ei.value!s} {ei.value!r}"

    texts.append(msg(lambda: s.transition(r.id, "settled"), IllegalTransition))
    texts.append(msg(lambda: s.spend(r.id, "song"), NotSettled))
    texts.append(msg(lambda: s.get("missing"), NotFound))
    texts.append(msg(lambda: s.key("missing"), NotFound))
    _settle_from_invoiced = ["paid_held", "rendering", "ready", "settled"]
    for st in _settle_from_invoiced:
        s.transition(r.id, st)
    for _ in range(3):
        s.spend(r.id, "song")
    texts.append(msg(lambda: s.spend(r.id, "song"), NoCredits))
    for t in texts:
        assert k.hex() not in t and repr(k) not in t and str(list(k)) not in t


def test_record_iteration_and_iterations_join_artifacts(store):
    r = _mk(store)
    store.record_iteration(r.id, 0, "song", "la la", "pop")
    store.record_iteration(r.id, 1, "lyrics", "", "")
    store.attach_artifact(r.id, 0, "p0.ogg", "b0.muc")
    its = store.iterations(r.id)
    assert [(i.n, i.kind, i.lyrics, i.style) for i in its] == [
        (0, "song", "la la", "pop"), (1, "lyrics", "", "")]
    assert (its[0].preview_path, its[0].blob_path, its[0].plain_path) == ("p0.ogg", "b0.muc", None)
    assert (its[1].preview_path, its[1].blob_path, its[1].plain_path) == (None, None, None)
    # upsert: a finished lyrics job overwrites the placeholder
    store.record_iteration(r.id, 1, "lyrics", "new words", "jazz")
    assert store.iterations(r.id)[1].lyrics == "new words"
    assert store.iterations(_mk(store).id) == []


def test_iterations_unknown_request_raises(store):
    with pytest.raises(NotFound):
        store.iterations("missing")
    with pytest.raises(NotFound):
        store.record_iteration("missing", 0, "song", "", "")


def test_ready_can_expire_but_not_cancel(store):
    r = _mk(store)
    for s in ("paid_held", "rendering", "ready"):
        store.transition(r.id, s)
    assert store.transition(r.id, "expired").state == "expired"
    with pytest.raises(IllegalTransition):
        store.transition(r.id, "settled")


def test_refund_adds_cost_back_capped_at_allowance(store):
    r = _mk(store)
    with pytest.raises(NotSettled):
        store.refund(r.id, "song")
    _settle(store, r.id)
    assert store.spend(r.id, "song") == 7
    assert store.spend(r.id, "lyrics") == 6
    assert store.refund(r.id, "song") == 9
    assert store.refund(r.id, "song") == 10  # capped at the allowance, never 12
    assert store.get(r.id).credits_left == 10
    with pytest.raises(ValueError):
        store.refund(r.id, "bogus")
    with pytest.raises(NotFound):
        store.refund("missing", "song")


def test_old_database_gains_iteration_failed_column(tmp_path):
    import sqlite3
    path = tmp_path / "old.db"
    db = sqlite3.connect(path)
    db.executescript(
        "CREATE TABLE requests (id TEXT PRIMARY KEY, idea TEXT NOT NULL, kind TEXT NOT NULL,"
        " lyrics TEXT NOT NULL, style TEXT NOT NULL, state TEXT NOT NULL, payment_hash TEXT, k BLOB,"
        " credits_left INTEGER NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL);"
        "CREATE TABLE iterations (request_id TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL,"
        " lyrics TEXT NOT NULL, style TEXT NOT NULL, PRIMARY KEY (request_id, n));"
        "INSERT INTO requests VALUES ('r', 'i', 'song', 'l', 's', 'settled', NULL, NULL, 7, 0, 0);"
        "INSERT INTO iterations VALUES ('r', 0, 'song', 'l', 's'), ('r', 1, 'song', 'l', 's');")
    db.commit()
    db.close()
    s = Store(path)
    assert [it.failed for it in s.iterations("r")] == [False, False]
    assert s.fail_iteration("r", 1, "song") == 10
    assert s.fail_iteration("r", 1, "song") is None  # never twice
    assert s.fail_iteration("r", 0, "song") is None  # the paid render is not a later version
    assert s.get("r").credits_left == 10
