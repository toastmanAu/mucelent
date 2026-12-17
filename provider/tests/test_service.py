import hashlib
import json
import subprocess
import time
from pathlib import Path

import httpx
import pytest

from mucelent_provider import crypto, service
from mucelent_provider.broker_client import BrokerError, JobNotFound, JobStatus
from mucelent_provider.config import ProviderConfig
from mucelent_provider.fiber_rpc import FiberRpcError
from mucelent_provider.service import create_app
from mucelent_provider.store import Store

PRICE = 2_000_000_000
BASE = "http://prov.test"


class FakeRpc:
    def __init__(self):
        self.invoices: dict[str, str] = {}
        self.created: list[dict] = []
        self.settled: list[tuple[str, bytes]] = []
        self.cancelled: list[str] = []
        self.fail: set[str] = set()  # unreachable: a transport failure
        self.refuse: set[str] = set()  # the node answers with a JSON-RPC error

    def _maybe_fail(self, name):
        if name in self.fail:
            raise FiberRpcError(-1, f"{name} unavailable")
        if name in self.refuse:
            raise FiberRpcError(-32000, f"{name} refused", answered=True)

    async def new_hold_invoice(self, amount_shannons, payment_hash, description, expiry_s):
        self._maybe_fail("new_hold_invoice")
        self.created.append(dict(amount_shannons=amount_shannons, payment_hash=payment_hash,
                                 description=description, expiry_s=expiry_s))
        self.invoices[payment_hash] = "Open"
        return "fibt1" + payment_hash[2:18]

    async def invoice_status(self, payment_hash):
        self._maybe_fail("invoice_status")
        if payment_hash not in self.invoices:
            raise FiberRpcError(-32000, "invoice not found", answered=True)
        return self.invoices[payment_hash]

    async def settle(self, payment_hash, preimage):
        self._maybe_fail("settle")
        self.settled.append((payment_hash, preimage))
        self.invoices[payment_hash] = "Paid"

    async def cancel(self, payment_hash):
        self._maybe_fail("cancel")
        if payment_hash not in self.invoices:  # measured fnn reply for an unknown hash
            raise FiberRpcError(-32000, "invoice not found", answered=True)
        self.cancelled.append(payment_hash)
        self.invoices[payment_hash] = "Cancelled"

    async def node_info(self):
        return {"pubkey": "03" + "ab" * 32}


def _sine(path: Path, seconds: int = 3) -> Path:
    subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
         "-i", f"sine=frequency=440:duration={seconds}:sample_rate=44100", "-ac", "2",
         str(path)], check=True)
    return path


class FakeBroker:
    """In-memory broker: every job is done on its first status poll unless told otherwise."""

    def __init__(self, workdir: Path):
        self.workdir = workdir
        self.jobs: dict[str, tuple[str, dict]] = {}
        self.submitted: list[tuple[str, dict]] = []
        self.eta = 0
        self.fail_kinds: set[str] = set()
        self.hold = False
        self.forget = False
        self.queued: dict[str, int] = {}
        self.submit_fails = False
        self.lyrics_result = {"style": "synthpop, 120bpm", "lyrics": "[verse]\nhello"}

    async def submit(self, kind, params):
        if self.submit_fails:
            raise BrokerError("broker down")
        jid = f"job{len(self.jobs)}"
        self.jobs[jid] = (kind, params)
        self.submitted.append((kind, params))
        return jid

    async def status(self, job_id):
        if self.forget or job_id not in self.jobs:
            raise JobNotFound(job_id)
        kind, _ = self.jobs[job_id]
        if self.hold:
            return JobStatus("queued", 2, 300, None, None)
        if kind in self.fail_kinds:
            return JobStatus("failed", 0, 0, None, "boom")
        if kind == "lyrics":
            out = self.workdir / f"{job_id}.json"
            out.write_text(json.dumps(self.lyrics_result))
        else:
            out = self.workdir / f"{job_id}.wav"
            if not out.exists():
                _sine(out)
        return JobStatus("done", 0, 0, str(out), None)

    async def queue_eta_s(self):
        return self.eta

    async def queue_load(self):
        return self.eta, self.queued.get("lyrics", 0)


class Env:
    def __init__(self, tmp_path: Path):
        self.tmp = tmp_path
        self.cfg = ProviderConfig(
            id="prov-a", name="Provider A", public_url=BASE, fnn_rpc_url="http://fnn",
            fnn_ws_addr="/dns4/a.example/tcp/443/wss", price_shannons=PRICE,
            kinds=["song", "instrumental"], broker_url="http://broker",
            data_dir=str(tmp_path / "data"))
        self.rpc = FakeRpc()
        work = tmp_path / "broker"
        work.mkdir()
        self.broker = FakeBroker(work)
        self.store = Store(tmp_path / "s.db", allowance=self.cfg.allowance, costs=self.cfg.costs)
        self.build()

    def build(self):
        self.app = create_app(self.cfg, self.rpc, self.broker, self.store,
                              run_loop=False, draft_poll_s=0.001)
        self.svc = self.app.state.service
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=BASE)

    async def create(self, headers=None, **over):
        body = {"idea": "a song about rain", "kind": "song", "lyrics": "[verse]\nrain",
                "style": "lofi"} | over
        r = await self.client.post("/requests", json=body, headers=headers)
        assert r.status_code == 200, r.text
        return r.json()

    async def settled_request(self, **over):
        req = await self.create(**over)
        self.rpc.invoices[req["payment_hash"]] = "Received"
        await self.svc.tick()
        assert self.store.get(req["id"]).state == "settled"
        return req


@pytest.fixture
def env(tmp_path):
    return Env(tmp_path)


async def test_drafts_limited_per_ip_not_per_session(env):
    limit = env.cfg.drafts_per_ip_per_hour
    assert limit == 6
    for i in range(limit):  # rotating the client-chosen session id buys nothing
        r = await env.client.post("/drafts", json={"idea": "rain", "kind": "song", "session": f"s{i}"})
        assert r.status_code == 200, r.text
        assert r.json() == env.broker.lyrics_result
    r = await env.client.post("/drafts", json={"idea": "rain", "kind": "song", "session": "fresh"})
    assert r.status_code == 429 and r.json() == {"reason": "draft_limit"}
    # session is optional now (kept only for older web builds)
    assert (await env.client.post("/drafts", json={"idea": "r", "kind": "song"})).status_code == 429
    # another client (through the tunnel) is not affected; nothing was ever invoiced
    r = await env.client.post("/drafts", json={"idea": "rain", "kind": "song"},
                              headers={"cf-connecting-ip": "203.0.113.9"})
    assert r.status_code == 200
    assert env.rpc.created == []
    assert env.broker.submitted[0][1] == {"idea": "rain", "kind": "song", "seconds": service.SONG_SECONDS}


async def test_draft_window_is_one_hour(env):
    clock = _Clock()
    env.svc._now = clock
    body = {"idea": "rain", "kind": "song"}
    for _ in range(env.cfg.drafts_per_ip_per_hour):
        assert (await env.client.post("/drafts", json=body)).status_code == 200
    assert (await env.client.post("/drafts", json=body)).status_code == 429
    clock.t += 3599
    assert (await env.client.post("/drafts", json=body)).status_code == 429
    clock.t += 1
    assert (await env.client.post("/drafts", json=body)).status_code == 200


async def test_ipv6_drafts_counted_per_48(env):
    body = {"idea": "rain", "kind": "song"}
    for i in range(env.cfg.drafts_per_ip_per_hour):  # a different /64 every time, same /48
        h = {"cf-connecting-ip": f"2001:db8:abcd:{i:x}::1"}
        assert (await env.client.post("/drafts", json=body, headers=h)).status_code == 200
    h = {"cf-connecting-ip": "2001:db8:abcd:ffff::99"}
    assert (await env.client.post("/drafts", json=body, headers=h)).status_code == 429
    h = {"cf-connecting-ip": "2001:db8:abce::1"}
    assert (await env.client.post("/drafts", json=body, headers=h)).status_code == 200


async def test_cf_connecting_ip_trusted_only_from_loopback_peer(env):
    remote = httpx.AsyncClient(transport=httpx.ASGITransport(app=env.app, client=("198.51.100.7", 1)),
                               base_url=BASE)
    body = {"idea": "rain", "kind": "song"}
    for i in range(env.cfg.drafts_per_ip_per_hour):
        h = {"cf-connecting-ip": f"203.0.113.{i}"}  # forged: ignored, the peer is not loopback
        assert (await remote.post("/drafts", json=body, headers=h)).status_code == 200
    r = await remote.post("/drafts", json=body, headers={"cf-connecting-ip": "203.0.113.200"})
    assert r.status_code == 429


async def test_draft_refused_busy_when_lyrics_backlog(env):
    body = {"idea": "rain", "kind": "song"}
    env.broker.queued = {"lyrics": 3}
    r = await env.client.post("/drafts", json=body)
    assert r.status_code == 503 and r.json() == {"reason": "busy"}
    assert env.broker.submitted == []
    env.broker.queued = {"lyrics": 2, "song": 5}
    assert (await env.client.post("/drafts", json=body)).status_code == 200


async def test_draft_refused_busy_when_queue_half_full(env):
    body = {"idea": "rain", "kind": "song"}
    env.broker.eta = env.cfg.max_queue_eta_s // 2 + 1
    assert (await env.client.post("/drafts", json=body)).json() == {"reason": "busy"}
    env.broker.eta = env.cfg.max_queue_eta_s // 2
    assert (await env.client.post("/drafts", json=body)).status_code == 200


async def test_busy_and_failed_drafts_are_not_counted(env):
    body = {"idea": "rain", "kind": "song"}
    env.broker.queued = {"lyrics": 9}
    for _ in range(10):
        assert (await env.client.post("/drafts", json=body)).status_code == 503
    env.broker.queued = {}
    env.broker.fail_kinds = {"lyrics"}
    for _ in range(10):  # M-6: draft_failed hands the draft back
        r = await env.client.post("/drafts", json=body)
        assert r.status_code == 502 and r.json() == {"reason": "draft_failed"}
    env.broker.fail_kinds = set()
    env.broker.submit_fails = True
    for _ in range(10):  # M-6: broker errors hand it back too
        r = await env.client.post("/drafts", json=body)
        assert r.status_code == 502 and r.json() == {"reason": "broker_unavailable"}
    env.broker.submit_fails = False
    for _ in range(env.cfg.drafts_per_ip_per_hour):
        assert (await env.client.post("/drafts", json=body)).status_code == 200
    assert (await env.client.post("/drafts", json=body)).status_code == 429


async def test_instrumental_draft_does_not_send_seconds(env):
    r = await env.client.post("/drafts", json={"idea": "rain", "kind": "instrumental", "session": "s"})
    assert r.status_code == 200, r.text
    assert env.broker.submitted[0] == ("lyrics", {"idea": "rain", "kind": "instrumental"})


async def test_draft_times_out_with_504(env, monkeypatch):
    monkeypatch.setattr(service, "DRAFT_TIMEOUT_S", 0.05)
    env.broker.hold = True
    r = await env.client.post("/drafts", json={"idea": "x", "kind": "song", "session": "s"})
    assert r.status_code == 504


async def test_draft_with_style_passes_stripped_style_to_broker(env):
    style = "synthwave, nostalgic, analog synths, airy male vocal"
    r = await env.client.post("/drafts", json={"idea": "rain", "kind": "song", "style": f"  {style} "})
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"lyrics", "style"}
    kind, params = env.broker.submitted[0]
    assert kind == "lyrics" and params["style"] == style and params["idea"] == "rain"


async def test_draft_without_style_sends_no_style_param(env):
    for body in ({"idea": "rain", "kind": "song"}, {"idea": "rain", "kind": "song", "style": None}):
        assert (await env.client.post("/drafts", json=body)).status_code == 200
    assert all("style" not in params for _, params in env.broker.submitted)


@pytest.mark.parametrize("style", ["", "   ", "a" * 201, "pop\nrock", "pop\rrock", "pop\x00", "pop\x1b[0m",
                                   "pop\u2028rock", "pop\trock", "pop\u202erock", "pop\u200brock", "\ufeffpop", 5, ["pop"]])
async def test_bad_draft_style_is_refused_and_not_counted(env, style):
    r = await env.client.post("/drafts", json={"idea": "rain", "kind": "song", "style": style})
    assert r.status_code == 422
    assert env.broker.submitted == []
    for _ in range(env.cfg.drafts_per_ip_per_hour):
        assert (await env.client.post("/drafts", json={"idea": "r", "kind": "song"})).status_code == 200


def test_draft_deadline_is_inside_cloudflares_100_s_edge_timeout():
    # Through the tunnel the edge answers 524 after ~100 s; our 504 must come first.
    assert service.DRAFT_TIMEOUT_S <= 90


async def test_timed_out_draft_is_not_counted(env, monkeypatch):
    monkeypatch.setattr(service, "DRAFT_TIMEOUT_S", 0.05)
    env.broker.hold = True
    body = {"idea": "x", "kind": "song", "session": "s"}
    assert (await env.client.post("/drafts", json=body)).status_code == 504
    env.broker.hold = False
    for _ in range(env.cfg.drafts_per_ip_per_hour):
        r = await env.client.post("/drafts", json=body)
        assert r.status_code == 200, r.text
    assert (await env.client.post("/drafts", json=body)).status_code == 429


async def test_create_request_issues_hold_invoice_with_sha256_of_stored_key(env):
    req = await env.create()
    k = env.store.key(req["id"])
    assert req["payment_hash"] == "0x" + hashlib.sha256(k).hexdigest()
    assert req["amount_shannons"] == PRICE
    (inv,) = env.rpc.created
    assert inv == dict(amount_shannons=PRICE, payment_hash=req["payment_hash"],
                       description="Mucelent: a song about rain", expiry_s=600)
    assert req["invoice_address"].startswith("fibt1")
    assert env.store.get(req["id"]).state == "invoiced"
    # pay first: nothing rendered yet, and K never leaves the service
    assert env.broker.submitted == []
    assert k.hex() not in json.dumps(req)
    got = (await env.client.get(f"/requests/{req['id']}")).json()
    assert k.hex() not in json.dumps(got)
    await env.svc.tick()  # invoice still Open
    assert env.broker.submitted == [] and env.rpc.settled == []


async def test_invoice_failure_cancels_request_with_502(env):
    env.rpc.fail.add("new_hold_invoice")
    r = await env.client.post("/requests", json={"idea": "x", "kind": "song", "lyrics": "l",
                                                 "style": "s"})
    assert r.status_code == 502 and r.json() == {"reason": "fiber_unavailable"}
    assert [x.state for x in env.store.list_in({"invoiced", "cancelled"})] == ["cancelled"]


async def test_received_starts_render_and_settles_with_key_after_blob_exists(env, monkeypatch):
    encoded: list[bytes] = []
    real_encode = service.encode_full

    def spy_encode(wav, out):
        res = real_encode(wav, out)
        encoded.append(Path(out).read_bytes())
        return res

    monkeypatch.setattr(service, "encode_full", spy_encode)

    real_settle = env.rpc.settle

    async def settle_checks_blob(payment_hash, preimage):
        # At the moment of settle the ciphertext must already be on disk.
        (art,) = env.store.artifacts(req["id"])
        assert Path(art.blob_path).is_file()
        await real_settle(payment_hash, preimage)

    env.rpc.settle = settle_checks_blob

    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()

    assert env.broker.submitted == [("song", {"style": "lofi", "lyrics": "[verse]\nrain",
                                              "seconds": service.SONG_SECONDS})]
    (settled_hash, preimage) = env.rpc.settled[0]
    assert len(env.rpc.settled) == 1
    assert settled_hash == req["payment_hash"]
    assert "0x" + hashlib.sha256(preimage).hexdigest() == req["payment_hash"]
    assert env.store.get(req["id"]).state == "settled"

    got = (await env.client.get(f"/requests/{req['id']}")).json()
    (it0,) = got["iterations"]
    assert it0["n"] == 0 and it0["kind"] == "song" and it0["audio_url"] is None
    blob = (await env.client.get(it0["blob_url"].removeprefix(BASE))).content
    assert crypto.decrypt_song(preimage, blob) == encoded[0]
    assert encoded[0][:4] == b"OggS"
    preview = await env.client.get(it0["preview_url"].removeprefix(BASE))
    assert preview.status_code == 200 and preview.content[:4] == b"OggS"
    # no plaintext full song is left behind anywhere under data_dir
    for f in Path(env.cfg.data_dir).rglob("*"):
        if f.is_file():
            assert f.read_bytes() != encoded[0]
    await env.svc.tick()
    assert len(env.rpc.settled) == 1


async def test_never_settles_without_ciphertext(env, monkeypatch):
    def boom(*a, **kw):
        raise OSError("disk full")

    monkeypatch.setattr(env.store, "attach_artifact", boom)
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    for _ in range(2):
        await env.svc.tick()
    assert env.rpc.settled == []
    assert env.store.get(req["id"]).state == "rendering"
    # after repeated failures the held payment is released, never settled
    for _ in range(service.MAX_FINALIZE_ATTEMPTS):
        await env.svc.tick()
    assert env.rpc.settled == []
    assert env.rpc.cancelled == [req["payment_hash"]]
    assert env.store.get(req["id"]).state == "cancelled"


async def test_ready_without_blob_on_disk_does_not_settle(env):
    req = await env.create()
    rid = req["id"]
    for s in ("paid_held", "rendering", "ready"):
        env.store.transition(rid, s)
    env.store.attach_artifact(rid, 0, "p.ogg", str(env.tmp / "missing.muc"))
    await env.svc.tick()
    assert env.rpc.settled == [] and env.store.get(rid).state == "ready"


async def test_render_failure_cancels_invoice(env):
    env.broker.fail_kinds.add("song")
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    env.rpc.fail.add("cancel")
    await env.svc.tick()
    # cancel RPC failed: state unchanged, retried next tick
    assert env.store.get(req["id"]).state == "rendering"
    env.rpc.fail.discard("cancel")
    await env.svc.tick()
    assert env.rpc.cancelled == [req["payment_hash"]]
    assert env.rpc.settled == []
    assert env.store.get(req["id"]).state == "cancelled"


async def test_settle_failure_stays_ready_and_retries(env):
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    env.rpc.fail.add("settle")
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "ready"
    env.rpc.fail.discard("settle")
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "settled"


async def test_settled_on_node_but_not_recorded_is_reconciled(env):
    # crash after settle RPC, before the state write: next settle errors, node says Paid
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    env.rpc.fail.add("settle")
    await env.svc.tick()
    env.rpc.invoices[req["payment_hash"]] = "Paid"
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "settled"


async def test_expired_and_cancelled_invoices(env):
    a = await env.create()
    b = await env.create()
    env.rpc.invoices[a["payment_hash"]] = "Expired"
    env.rpc.invoices[b["payment_hash"]] = "Cancelled"
    await env.svc.tick()
    assert env.store.get(a["id"]).state == "expired"
    assert env.store.get(b["id"]).state == "cancelled"
    assert env.broker.submitted == []


async def test_restart_requeues_held_requests(env):
    req = await env.create()
    rid = req["id"]
    env.store.transition(rid, "paid_held")
    env.store.transition(rid, "rendering")  # was rendering when the process died
    env.broker.hold = True
    env.build()  # new process: fresh in-memory job table
    async with env.app.router.lifespan_context(env.app):
        assert env.store.get(rid).state == "paid_held"
        await env.svc.tick()
    assert env.broker.submitted == [("song", {"style": "lofi", "lyrics": "[verse]\nrain",
                                              "seconds": service.SONG_SECONDS})]
    assert env.store.get(rid).state == "rendering"
    got = (await env.client.get(f"/requests/{rid}")).json()
    assert got["queue_position"] == 2 and got["eta_s"] == 300


async def test_lost_broker_job_is_resubmitted(env):
    env.broker.hold = True
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    env.broker.forget = True  # broker restarted and lost the job
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "paid_held"
    env.broker.forget = env.broker.hold = False
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "settled"
    assert len(env.broker.submitted) == 2


async def test_refuses_invoice_when_queue_full(env):
    env.broker.eta = 1801
    r = await env.client.post("/requests", json={"idea": "x", "kind": "song", "lyrics": "l",
                                                 "style": "s"})
    assert r.status_code == 503
    assert r.json() == {"reason": "queue_full", "queue_eta_s": 1801}
    assert env.rpc.created == []
    env.broker.eta = 1800
    await env.create()
    assert len(env.rpc.created) == 1


async def test_iteration_spends_credits_and_returns_plain_audio(env):
    req = await env.settled_request()
    rid = req["id"]
    r = await env.client.post(f"/requests/{rid}/iterations",
                              json={"action": "instrumental", "style": "ambient"})
    assert r.status_code == 200, r.text
    assert r.json() == {"n": 1, "credits_left": 8}
    assert env.broker.submitted[-1] == ("instrumental", {"style": "ambient",
                                                        "seconds": service.INSTRUMENTAL_SECONDS})
    await env.svc.tick()
    got = (await env.client.get(f"/requests/{rid}")).json()
    assert got["credits_left"] == 8
    it1 = got["iterations"][1]
    assert it1["n"] == 1 and it1["kind"] == "instrumental" and it1["blob_url"] is None
    assert it1["pending"] is False
    audio = await env.client.get(it1["audio_url"].removeprefix(BASE))
    assert audio.status_code == 200 and audio.content[:4] == b"OggS"
    # lyrics iteration: new words, no audio
    r = await env.client.post(f"/requests/{rid}/iterations",
                              json={"action": "lyrics", "instruction": "more rain"})
    assert r.json() == {"n": 2, "credits_left": 7}
    assert env.broker.submitted[-1] == ("lyrics", {
        "idea": "a song about rain", "kind": "song", "previous_lyrics": "[verse]\nrain",
        "instruction": "more rain", "seconds": service.SONG_SECONDS, "style": "ambient"})
    await env.svc.tick()
    it2 = (await env.client.get(f"/requests/{rid}")).json()["iterations"][2]
    assert (it2["lyrics"], it2["style"]) == (env.broker.lyrics_result["lyrics"],
                                            env.broker.lyrics_result["style"])
    assert it2["audio_url"] is None and it2["preview_url"] is None
    # a song iteration without explicit lyrics uses the latest lyrics
    await env.client.post(f"/requests/{rid}/iterations", json={"action": "song"})
    assert env.broker.submitted[-1][1]["lyrics"] == env.broker.lyrics_result["lyrics"]
    assert len(env.rpc.settled) == 1  # iterations never touch the invoice


async def test_iteration_before_settled_is_409(env):
    req = await env.create()
    r = await env.client.post(f"/requests/{req['id']}/iterations", json={"action": "lyrics"})
    assert r.status_code == 409
    assert env.store.get(req["id"]).credits_left == 10
    assert env.broker.submitted == []


async def test_no_credits_is_402(env):
    req = await env.settled_request()
    rid = req["id"]
    for left in (7, 4, 1):
        r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "song"})
        assert r.json()["credits_left"] == left
    before = len(env.broker.submitted)
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "song"})
    assert r.status_code == 402 and r.json() == {"reason": "no_credits"}
    assert len(env.broker.submitted) == before
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "lyrics"})
    assert r.json()["credits_left"] == 0


async def test_files_confined_to_data_dir(env):
    secret = env.tmp / "secret.txt"
    secret.write_text("nope")
    data = Path(env.cfg.data_dir)
    (data / "provider.db").write_text("db")
    (data / "notes.ogg").write_text("not ours")
    (data / ".work" / ("a" * 32 + "-0.ogg")).write_text("clear song in progress")
    for name in ("..%2Fsecret.txt", "%2E%2E%2Fs.db", "s.db", "secret.txt", "provider.db",
                 "notes.ogg", ".work%2F" + "a" * 32 + "-0.ogg", "0" * 32 + "-0.ogg"):
        r = await env.client.get(f"/files/{name}")
        assert r.status_code == 404, name


async def test_info_and_cors(env):
    env.broker.eta = 77
    r = await env.client.get("/info", headers={"Origin": "http://127.0.0.1:5173"})
    assert r.json() == {
        "id": "prov-a", "name": "Provider A", "price_shannons": PRICE, "allowance": 10,
        "costs": {"song": 3, "instrumental": 2, "lyrics": 1}, "kinds": ["song", "instrumental"],
        "fnn_pubkey": "03" + "ab" * 32, "fnn_ws_addr": "/dns4/a.example/tcp/443/wss",
        "fnn_p2p_addr": None, "queue_eta_s": 77, "public_url": BASE,
        "cover_price_shannons": 0, "song_engine": "yue2"}
    assert r.headers["access-control-allow-origin"] == "http://127.0.0.1:5173"
    r = await env.client.get("/info", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in r.headers


async def test_info_publishes_p2p_addr_for_native_nodes(env):
    # A listener's own fnn cannot dial /wss (no TLS transport): it needs the plain TCP address.
    env.cfg.fnn_p2p_addr = "/ip4/127.0.0.1/tcp/8240/p2p/QmPeer"
    r = await env.client.get("/info")
    assert r.json()["fnn_p2p_addr"] == "/ip4/127.0.0.1/tcp/8240/p2p/QmPeer"
    assert r.json()["fnn_ws_addr"] == "/dns4/a.example/tcp/443/wss"


async def test_key_never_logged(env, caplog):
    caplog.set_level("DEBUG")
    req = await env.create()
    k = env.store.key(req["id"])
    env.rpc.invoices[req["payment_hash"]] = "Received"

    async def echoing_settle(payment_hash, preimage):
        # a node error that echoes its params must not put K in our logs
        raise FiberRpcError(-1, f"settle failed for preimage 0x{preimage.hex()}")

    env.rpc.settle = echoing_settle
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "ready"
    assert "settle" in caplog.text
    assert k.hex() not in caplog.text and repr(k) not in caplog.text


async def test_ready_request_expires_if_node_timed_out_payment(env):
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    env.rpc.fail.add("settle")
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "ready"  # node still holds it: keep retrying
    env.rpc.invoices[req["payment_hash"]] = "Expired"  # hold timed out on the node
    env.rpc.fail.discard("settle")
    settle_calls = []
    real_settle = env.rpc.settle

    async def failing_settle(h, k):
        settle_calls.append(h)
        raise FiberRpcError(-1, "invoice expired")

    env.rpc.settle = failing_settle
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "expired"
    await env.svc.tick()
    assert len(settle_calls) == 1  # stopped retrying
    env.rpc.settle = real_settle
    assert env.rpc.settled == []
    # Cancelled on the node is treated the same way
    req2 = await env.create()
    env.rpc.invoices[req2["payment_hash"]] = "Received"
    env.rpc.fail.add("settle")
    await env.svc.tick()
    env.rpc.invoices[req2["payment_hash"]] = "Cancelled"
    await env.svc.tick()
    assert env.store.get(req2["id"]).state == "expired"


async def test_too_many_open_invoices_is_429(env):
    env.cfg = env.cfg.model_copy(update={"max_open_invoices": 2})
    env.build()
    await env.create(headers={"cf-connecting-ip": "203.0.113.1"})
    b = await env.create(headers={"cf-connecting-ip": "203.0.113.2"})
    r = await env.client.post("/requests", json={"idea": "x", "kind": "song", "lyrics": "l",
                                                 "style": "s"},
                              headers={"cf-connecting-ip": "203.0.113.3"})
    assert r.status_code == 429 and r.json() == {"reason": "too_many_open"}
    assert len(env.rpc.created) == 2
    env.rpc.invoices[b["payment_hash"]] = "Expired"
    await env.svc.tick()
    await env.create(headers={"cf-connecting-ip": "203.0.113.3"})  # a slot freed up


async def test_open_unpaid_invoices_capped_per_ip(env):
    assert env.cfg.max_open_invoices_per_ip == 2
    a = await env.create()
    await env.create()
    r = await env.client.post("/requests", json={"idea": "x", "kind": "song", "lyrics": "l",
                                                 "style": "s"})
    assert r.status_code == 429 and r.json() == {"reason": "open_limit"}
    assert len(env.rpc.created) == 2
    # someone else (through the tunnel, another /48) still gets an invoice
    r = await env.client.post("/requests", json={"idea": "x", "kind": "song", "lyrics": "l",
                                                 "style": "s"},
                              headers={"cf-connecting-ip": "2001:db8:1::1"})
    assert r.status_code == 200
    # paying one frees a slot for the first client
    env.rpc.invoices[a["payment_hash"]] = "Received"
    await env.svc.tick()
    await env.create()


async def test_failed_iteration_refunds_credits(env):
    req = await env.settled_request()
    rid = req["id"]
    env.broker.fail_kinds.add("instrumental")
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "instrumental"})
    assert r.json()["credits_left"] == 8
    await env.svc.tick()
    got = (await env.client.get(f"/requests/{rid}")).json()
    assert got["credits_left"] == 10
    assert got["iterations"][1]["failed"] is True
    await env.svc.tick()  # refunded exactly once
    assert env.store.get(rid).credits_left == 10
    # a job the broker lost is refunded too
    env.broker.fail_kinds.clear()
    env.broker.forget = True
    await env.client.post(f"/requests/{rid}/iterations", json={"action": "lyrics"})
    await env.svc.tick()
    assert env.store.get(rid).credits_left == 10


async def test_transient_broker_error_keeps_iteration(env):
    from mucelent_provider.broker_client import BrokerError

    req = await env.create()
    rid = req["id"]
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "instrumental"})
    assert r.json() == {"n": 1, "credits_left": 8}

    real_status = env.broker.status
    calls = {"n": 0}

    async def flaky_status(job_id):
        calls["n"] += 1
        if calls["n"] == 1:
            raise BrokerError("connection refused")  # broker restarting
        return await real_status(job_id)

    env.broker.status = flaky_status
    await env.svc.tick()
    got = (await env.client.get(f"/requests/{rid}")).json()
    assert got["iterations"][1]["pending"] is True and got["iterations"][1]["failed"] is False
    assert got["credits_left"] == 8  # not refunded
    await env.svc.tick()
    got = (await env.client.get(f"/requests/{rid}")).json()
    it1 = got["iterations"][1]
    assert it1["pending"] is False and it1["failed"] is False
    assert it1["audio_url"] is not None
    assert got["credits_left"] == 8  # credits still spent


async def test_cors_allows_extra_origins(env):
    env.cfg = env.cfg.model_copy(update={"site_origin": "https://mucelent.example",
                                         "extra_origins": ["http://127.0.0.1:8480"]})
    env.build()
    for origin in ("https://mucelent.example", "http://127.0.0.1:8480"):
        r = await env.client.get("/info", headers={"Origin": origin})
        assert r.headers["access-control-allow-origin"] == origin
    r = await env.client.get("/info", headers={"Origin": "http://127.0.0.1:5173"})
    assert "access-control-allow-origin" not in r.headers


class _Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def _broker_down(env):
    from mucelent_provider.broker_client import BrokerError

    async def down(*_a, **_k):
        raise BrokerError("broker GET /jobs/x failed: All connection attempts failed")
    env.broker.status = down
    env.broker.submit = down


async def test_broker_lost_mid_render_cancels_after_grace(env, monkeypatch):
    # Live drill (Task 17): stopping the broker mid-render left the invoice held forever and
    # the listener on "Rendering"; the provider only logged a traceback every tick.
    clock = _Clock()
    monkeypatch.setattr(service.time, "monotonic", clock)
    env.broker.hold = True
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "rendering"
    _broker_down(env)
    await env.svc.tick()
    clock.t += service.BROKER_LOSS_S - 1
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "rendering"  # a broker restart is tolerated
    assert env.rpc.cancelled == []
    clock.t += 2
    await env.svc.tick()
    assert env.rpc.cancelled == [req["payment_hash"]]
    assert env.rpc.settled == []
    assert env.store.get(req["id"]).state == "cancelled"
    got = (await env.client.get(f"/requests/{req['id']}")).json()
    assert got["state"] == "cancelled"


async def test_broker_back_within_grace_keeps_render(env, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(service.time, "monotonic", clock)
    env.broker.hold = True
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    real_status, real_submit = env.broker.status, env.broker.submit
    _broker_down(env)
    await env.svc.tick()
    clock.t += service.BROKER_LOSS_S - 1
    env.broker.status, env.broker.submit = real_status, real_submit
    env.broker.hold = False
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "settled"
    # the outage clock was reset: a later, short outage does not count the old one
    assert env.rpc.cancelled == []


async def test_broker_unreachable_while_paid_held_cancels_after_grace(env, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(service.time, "monotonic", clock)
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    _broker_down(env)
    await env.svc.tick()  # Received -> paid_held, submit fails
    assert env.store.get(req["id"]).state == "paid_held"
    clock.t += service.BROKER_LOSS_S + 1
    await env.svc.tick()
    assert env.rpc.cancelled == [req["payment_hash"]]
    assert env.store.get(req["id"]).state == "cancelled"


async def test_broker_outage_logs_one_line_not_a_traceback(env, monkeypatch, caplog):
    clock = _Clock()
    monkeypatch.setattr(service.time, "monotonic", clock)
    env.broker.hold = True
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    _broker_down(env)
    caplog.set_level("WARNING")
    await env.svc.tick()
    assert not any(r.exc_info for r in caplog.records)
    assert any("broker unreachable" in r.getMessage() for r in caplog.records)


async def test_outage_clock_resets_after_recovery(env, monkeypatch):
    # Outage, recovery, then a second outage just under the grace: the first outage's time
    # must not be added to the second.
    clock = _Clock()
    monkeypatch.setattr(service.time, "monotonic", clock)
    env.broker.hold = True
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    real_status, real_submit = env.broker.status, env.broker.submit
    _broker_down(env)
    await env.svc.tick()
    clock.t += service.BROKER_LOSS_S - 1
    await env.svc.tick()
    env.broker.status, env.broker.submit = real_status, real_submit
    await env.svc.tick()  # recovered: still rendering (hold)
    assert env.store.get(req["id"]).state == "rendering"
    _broker_down(env)
    await env.svc.tick()
    clock.t += service.BROKER_LOSS_S - 1
    await env.svc.tick()
    assert env.rpc.cancelled == []
    assert env.store.get(req["id"]).state == "rendering"


async def test_lost_job_clears_the_outage_clock(env, monkeypatch):
    # Outage, then the broker comes back without the job (JobNotFound -> resubmit), then a
    # short outage on the resubmit: the first outage must not count towards it.
    clock = _Clock()
    monkeypatch.setattr(service.time, "monotonic", clock)
    env.broker.hold = True
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    await env.svc.tick()
    real_status, real_submit = env.broker.status, env.broker.submit
    _broker_down(env)
    await env.svc.tick()
    clock.t += service.BROKER_LOSS_S - 1
    await env.svc.tick()
    env.broker.status = real_status
    env.broker.forget = True
    await env.svc.tick()  # JobNotFound -> paid_held
    assert env.store.get(req["id"]).state == "paid_held"
    assert req["id"] not in env.svc._broker_down_since
    clock.t += 2
    await env.svc.tick()  # submit still down (env.broker.submit is the failing one)
    assert env.rpc.cancelled == []
    assert env.store.get(req["id"]).state == "paid_held"
    env.broker.submit, env.broker.forget = real_submit, False


async def _restart(env):
    env.build()  # a new process: empty in-memory job tables
    async with env.app.router.lifespan_context(env.app):
        pass


async def test_restart_refunds_iterations_that_were_in_flight(env):
    req = await env.settled_request()
    rid = req["id"]
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "instrumental"})
    assert r.json() == {"n": 1, "credits_left": 8}
    await env.svc.tick()  # delivered: keeps its credits
    env.broker.hold = True
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "song"})
    assert r.json() == {"n": 2, "credits_left": 5}
    r = await env.client.post(f"/requests/{rid}/iterations", json={"action": "lyrics"})
    assert r.json() == {"n": 3, "credits_left": 4}
    await _restart(env)  # n=2 and n=3 were in flight and are now lost
    assert env.store.get(rid).credits_left == 8
    view = (await env.client.get(f"/requests/{rid}")).json()
    by_n = {it["n"]: it for it in view["iterations"]}
    assert (by_n[1]["pending"], by_n[1]["failed"]) == (False, False)
    assert (by_n[2]["pending"], by_n[2]["failed"]) == (False, True)
    assert (by_n[3]["pending"], by_n[3]["failed"]) == (False, True)
    await _restart(env)  # refunded once, never twice
    assert env.store.get(rid).credits_left == 8


async def test_failed_iteration_stays_failed_and_unrefunded_after_restart(env):
    req = await env.settled_request()
    rid = req["id"]
    env.broker.fail_kinds = {"song"}
    await env.client.post(f"/requests/{rid}/iterations", json={"action": "song"})
    await env.svc.tick()  # failed and refunded: back to 10
    await env.client.post(f"/requests/{rid}/iterations", json={"action": "lyrics"})
    await env.svc.tick()  # delivered lyrics: 9
    assert env.store.get(rid).credits_left == 9
    await _restart(env)
    assert env.store.get(rid).credits_left == 9
    view = (await env.client.get(f"/requests/{rid}")).json()
    assert [it["failed"] for it in view["iterations"]] == [False, True, False]


# ---- a stale song invoice: the node must let go before the request is given up ----------


def _stale_clock(monkeypatch):
    real = time.time
    monkeypatch.setattr(service.time, "time", lambda: real() + service.STALE_INVOICE_S + 1)


async def test_stale_invoice_with_unreachable_node_stays_invoiced_then_proceeds(env, monkeypatch):
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"  # paid, but the node cannot be reached
    env.rpc.fail = {"invoice_status", "cancel"}
    _stale_clock(monkeypatch)
    for _ in range(3):
        await env.svc.tick()
    assert env.store.get(req["id"]).state == "invoiced"
    env.rpc.fail = set()
    await env.svc.tick()
    assert env.store.get(req["id"]).state != "expired"
    assert env.store.get(req["id"]).state in ("paid_held", "rendering", "ready", "settled")


async def test_stale_invoice_is_cancelled_on_the_node_before_it_is_expired(env, monkeypatch):
    req = await env.create()
    env.rpc.fail = {"invoice_status"}  # status unreadable, but cancel works
    _stale_clock(monkeypatch)
    await env.svc.tick()
    assert env.rpc.cancelled == [req["payment_hash"]]
    assert env.store.get(req["id"]).state == "expired"


async def test_stale_invoice_the_node_does_not_know_is_expired(env, monkeypatch):
    req = await env.create()
    del env.rpc.invoices[req["payment_hash"]]  # status answers "invoice not found"
    env.rpc.fail = {"cancel"}  # so only the status reply can prove it
    _stale_clock(monkeypatch)
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "expired" and env.rpc.cancelled == []


async def test_stale_invoice_expires_when_cancel_says_not_found(env, monkeypatch):
    req = await env.create()
    del env.rpc.invoices[req["payment_hash"]]
    env.rpc.fail = {"invoice_status"}  # status unreadable; cancel answers "invoice not found"
    _stale_clock(monkeypatch)
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "expired" and env.rpc.cancelled == []


async def test_stale_invoice_with_an_unrelated_node_error_stays_invoiced(env, monkeypatch):
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    env.rpc.refuse = {"invoice_status", "cancel"}  # answered, but not "invoice not found"
    _stale_clock(monkeypatch)
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "invoiced"


async def test_song_settle_error_never_chains_k_into_a_later_traceback(env, caplog, monkeypatch):
    import traceback
    caplog.set_level("DEBUG")
    req = await env.create()
    env.rpc.invoices[req["payment_hash"]] = "Received"
    env.rpc.fail.add("settle")
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "ready"
    k = env.store.key(req["id"])
    env.rpc.fail.discard("settle")

    async def echoing(payment_hash, preimage):
        raise FiberRpcError(-1, f"rejected preimage 0x{preimage.hex()} ({preimage.hex().upper()})")

    async def expired(payment_hash):
        return "Expired"

    def broken_transition(rid, to, **kw):
        raise RuntimeError("database is locked")

    env.rpc.settle = echoing
    env.rpc.invoice_status = expired
    monkeypatch.setattr(env.store, "transition", broken_transition)
    await env.svc.tick()
    text = caplog.text + "".join(
        "".join(traceback.format_exception(*r.exc_info)) for r in caplog.records if r.exc_info)
    assert "database is locked" in text  # the follow-up failure was logged
    assert k.hex() not in text.lower()


async def test_song_invoice_the_node_never_lets_go_of_is_given_up_at_the_ceiling(env, monkeypatch):
    """Past the ceiling (invoice expiry + the 24 h final-hop TLC lifetime + margin) no payment
    can still be held, so the request stops holding an open-invoice slot."""
    req = await env.create()
    env.rpc.refuse = {"invoice_status", "cancel"}  # answered, never "invoice not found"
    real = time.time
    monkeypatch.setattr(service.time, "time", lambda: real() + service.HELD_CEILING_S - 60)
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "invoiced"  # just under: still kept
    monkeypatch.setattr(service.time, "time", lambda: real() + service.HELD_CEILING_S + 60)
    await env.svc.tick()
    assert env.store.get(req["id"]).state == "expired"
    assert env.svc.open_invoices_of("127.0.0.1") == 0


def test_the_ceiling_outlasts_any_held_payment():
    assert service.HELD_CEILING_S >= service.INVOICE_EXPIRY_S + 24 * 3600 + 3600


@pytest.mark.parametrize("style,sent", [
    ("shoegaze, hazy, layered guitars", "shoegaze, hazy, layered guitars"),  # kept: the rewrite is words only
    ("  dream pop  ", "dream pop"),
    ("a" * 201, None),          # the broker would refuse it: fall back to a model-written style
    ("pop\nrock", None),
    ("pop\u202erock", None),
])
def test_rewrite_style_follows_the_broker_rule(style, sent):
    assert service.rewrite_style(style) == sent


# ---- instrumental length ----

async def test_instrumental_request_renders_at_the_chosen_length(env):
    created = await env.create(kind="instrumental", lyrics="", seconds=180)
    r = env.store.get(created["id"])
    assert r.seconds == 180
    assert service._render_job(r.kind, r.lyrics, r.style, r.seconds) == (
        "instrumental", {"style": r.style, "seconds": 180})


async def test_instrumental_request_without_a_length_renders_the_default(env):
    created = await env.create(kind="instrumental", lyrics="")
    r = env.store.get(created["id"])
    assert r.seconds is None
    assert service._render_job(r.kind, r.lyrics, r.style, r.seconds)[1]["seconds"] == service.INSTRUMENTAL_SECONDS


@pytest.mark.parametrize("seconds", [29, 301, 0, -1, "60", 60.5, True])
async def test_bad_length_is_refused(env, seconds):
    body = {"idea": "x", "kind": "instrumental", "style": "ambient", "seconds": seconds}
    assert (await env.client.post("/requests", json=body)).status_code == 422
    assert (await env.client.post("/drafts", json={"idea": "x", "kind": "instrumental", "seconds": seconds})).status_code == 422
    assert env.broker.submitted == []


async def test_a_song_takes_no_length(env):
    body = {"idea": "x", "kind": "song", "lyrics": "[verse]\na\n[chorus]\nb", "style": "pop", "seconds": 120}
    assert (await env.client.post("/requests", json=body)).status_code == 422
    assert (await env.client.post("/drafts", json={"idea": "x", "kind": "song", "seconds": 120})).status_code == 422


async def test_instrumental_draft_passes_the_length_to_the_model(env):
    r = await env.client.post("/drafts", json={"idea": "rain", "kind": "instrumental", "seconds": 180})
    assert r.status_code == 200, r.text
    assert env.broker.submitted[0] == ("lyrics", {"idea": "rain", "kind": "instrumental", "seconds": 180})


async def test_a_new_instrumental_version_keeps_the_requests_length(env):
    req = await env.settled_request(kind="instrumental", lyrics="", seconds=120)
    r = await env.client.post(f"/requests/{req['id']}/iterations", json={"action": "instrumental"})
    assert r.status_code == 200, r.text
    assert env.broker.submitted[-1][0] == "instrumental" and env.broker.submitted[-1][1]["seconds"] == 120


def test_store_adds_the_length_column_to_an_older_database(tmp_path):
    import sqlite3
    from mucelent_provider.store import Store
    path = tmp_path / "old.db"
    Store(path).close()
    db = sqlite3.connect(path)
    db.execute("ALTER TABLE requests DROP COLUMN seconds")
    db.execute("INSERT INTO requests (id, idea, kind, lyrics, style, state, credits_left, created_at, updated_at)"
               " VALUES ('a', 'i', 'instrumental', '', 's', 'invoiced', 10, 0, 0)")
    db.commit(); db.close()
    store = Store(path)
    assert store.get("a").seconds is None
    assert store.create("i", "instrumental", "", "s", 90).seconds == 90


# ---- song engine (ACE Music beside YuE2) ----

def test_song_engine_picks_the_broker_kind():
    assert service._render_job("song", "l", "s", None)[0] == "song"
    assert service._render_job("song", "l", "s", None, song_engine="yue2")[0] == "song"
    assert service._render_job("song", "l", "s", None, song_engine="ace") == (
        "song-ace", {"style": "s", "lyrics": "l", "seconds": service.SONG_SECONDS})
    # The engine names a song model only; instrumentals stay on Stable Audio.
    assert service._render_job("instrumental", "", "s", 60, song_engine="ace")[0] == "instrumental"


async def test_paid_song_renders_on_the_providers_engine(env):
    env.cfg.song_engine = "ace"
    req = await env.settled_request()
    assert env.broker.submitted[-1][0] == "song-ace"
    assert env.store.get(req["id"]).state == "settled"


async def test_song_iteration_renders_on_the_providers_engine(env):
    env.cfg.song_engine = "ace"
    req = await env.settled_request()
    r = await env.client.post(f"/requests/{req['id']}/iterations", json={"action": "song"})
    assert r.status_code == 200, r.text
    assert env.broker.submitted[-1][0] == "song-ace"


async def test_info_publishes_the_song_engine(env):
    assert (await env.client.get("/info")).json()["song_engine"] == "yue2"
    env.cfg.song_engine = "ace"
    assert (await env.client.get("/info")).json()["song_engine"] == "ace"


async def test_ace_provider_refuses_text_over_its_limit_before_any_invoice(env):
    env.cfg.song_engine = "ace"
    body = {"idea": "x", "kind": "song", "style": "lofi", "lyrics": "l" * (4096 - 4 + 1)}
    r = await env.client.post("/requests", json=body)
    assert r.status_code == 400
    assert r.json() == {"reason": "text_too_long", "max_chars": 4096}
    assert env.rpc.created == []
    body["lyrics"] = "l" * (4096 - 4)  # exactly at the limit is fine
    assert (await env.client.post("/requests", json=body)).status_code == 200


async def test_text_limit_applies_to_ace_songs_only(env):
    long = "l" * 5000
    await env.create(lyrics=long)                       # YuE2 takes it
    env.cfg.song_engine = "ace"
    await env.create(kind="instrumental", lyrics=long)  # instrumentals are Stable Audio


async def test_ace_song_iteration_over_the_limit_is_refused_without_spending(env):
    env.cfg.song_engine = "ace"
    req = await env.settled_request()
    before = env.store.get(req["id"]).credits_left
    submitted = len(env.broker.submitted)
    r = await env.client.post(f"/requests/{req['id']}/iterations",
                              json={"action": "song", "lyrics": "l" * 5000})
    assert r.status_code == 400 and r.json()["reason"] == "text_too_long"
    assert env.store.get(req["id"]).credits_left == before
    assert len(env.broker.submitted) == submitted
