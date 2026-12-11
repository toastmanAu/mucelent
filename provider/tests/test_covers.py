import asyncio
import io
from pathlib import Path

import pytest
from PIL import Image, ImageChops
from test_service import BASE, Env, FakeBroker, _Clock

from mucelent_provider import crypto, service
from mucelent_provider.broker_client import BrokerError, JobStatus
from mucelent_provider.media import MediaError, make_image_preview

COVER_PRICE = 200_000_000


def _png(path: Path, seed: int) -> None:
    # A smooth gradient: a JPEG of it is close to its downscale unless something is drawn on it.
    img = Image.linear_gradient("L").resize((1024, 1024)).convert("RGB")
    img = ImageChops.add(img, Image.new("RGB", (1024, 1024), (seed * 20, 40, 90)))
    img.save(path, "PNG")


def _changed(a: Image.Image, b: Image.Image) -> int:
    """Pixels whose grey level differs by more than 30."""
    return sum(ImageChops.difference(a, b).histogram()[31:])


class CoverBroker(FakeBroker):
    """FakeBroker plus the `cover` contract: a directory of 0.png..3.png, 1024x1024."""

    def __init__(self, workdir: Path):
        super().__init__(workdir)
        self.cover_hold = False
        self.cover_fail = False

    async def status(self, job_id):
        kind, params = self.jobs.get(job_id, (None, None))
        if kind != "cover" or self.forget:
            return await super().status(job_id)
        if self.cover_hold:
            return JobStatus("running", 0, 40, None, None)
        if self.cover_fail:
            return JobStatus("failed", 0, 0, None, "runner died")
        out = self.workdir / job_id / "cover"
        if not out.exists():
            out.mkdir(parents=True)
            for i in range(params["count"]):
                _png(out / f"{i}.png", i)
        return JobStatus("done", 0, 0, str(out), None)


def _cover_env(tmp_path, price=COVER_PRICE) -> Env:
    env = Env(tmp_path)
    env.cfg.cover_price_shannons = price
    env.broker = CoverBroker(env.broker.workdir)
    env.build()
    return env


@pytest.fixture
def cenv(tmp_path):
    return _cover_env(tmp_path)


def _cover_jobs(env):
    return [(k, p) for k, p in env.broker.submitted if k == "cover"]


async def _covers(env, rid):
    r = await env.client.get(f"/requests/{rid}")
    assert r.status_code == 200
    return r.json()["covers"]


async def _ready_set(env):
    req = await env.settled_request()
    r = await env.client.post(f"/requests/{req['id']}/covers")
    assert r.status_code == 200, r.text
    await env.svc.tick()
    assert (await _covers(env, req["id"]))["state"] == "ready"
    return req["id"]


async def test_start_requires_settled_request(cenv):
    req = await cenv.create()
    r = await cenv.client.post(f"/requests/{req['id']}/covers")
    assert r.status_code == 409 and r.json() == {"reason": "not_settled"}
    r = await cenv.client.post(f"/requests/{'0' * 32}/covers")
    assert r.status_code == 404 and r.json() == {"reason": "not_found"}
    assert _cover_jobs(cenv) == []
    assert await _covers(cenv, req["id"]) == {"state": "none", "price_shannons": COVER_PRICE,
                                              "items": []}


async def test_start_when_off_is_400(tmp_path):
    env = Env(tmp_path)  # the default config: covers off
    assert env.cfg.cover_price_shannons == 0
    req = await env.settled_request()
    r = await env.client.post(f"/requests/{req['id']}/covers")
    assert r.status_code == 400 and r.json() == {"reason": "covers_off"}
    assert await _covers(env, req["id"]) is None
    assert all(k != "cover" for k, _ in env.broker.submitted)


async def test_start_submits_one_cover_job_with_prompt_from_idea_and_style(cenv):
    req = await cenv.settled_request()
    r = await cenv.client.post(f"/requests/{req['id']}/covers")
    assert r.status_code == 200
    assert r.json() == {"state": "making", "price_shannons": COVER_PRICE, "items": []}
    [(kind, params)] = _cover_jobs(cenv)
    assert set(params) == {"prompt", "count"} and params["count"] == 4
    p = params["prompt"]
    assert "a song about rain" in p and "lofi" in p
    assert p.endswith("no text, no lettering") and len(p) <= 600


async def test_prompt_is_truncated_but_keeps_its_ending(cenv):
    req = await cenv.create(idea="storm " * 330, style="dark ambient drone " * 25)
    cenv.rpc.invoices[req["payment_hash"]] = "Received"
    await cenv.svc.tick()
    await cenv.client.post(f"/requests/{req['id']}/covers")
    [(_, params)] = _cover_jobs(cenv)
    p = params["prompt"]
    assert len(p) <= 600 and p.endswith("no text, no lettering")
    assert "storm" in p and "dark ambient drone" in p
    assert "\n" not in p


async def test_second_start_returns_existing_set(cenv):
    cenv.broker.cover_hold = True
    req = await cenv.settled_request()
    first = await cenv.client.post(f"/requests/{req['id']}/covers")
    await cenv.svc.tick()
    second = await cenv.client.post(f"/requests/{req['id']}/covers")
    assert second.status_code == 200 and second.json() == first.json()
    assert len(_cover_jobs(cenv)) == 1
    cenv.broker.cover_hold = False
    await cenv.svc.tick()
    third = await cenv.client.post(f"/requests/{req['id']}/covers")
    assert third.status_code == 200 and third.json()["state"] == "ready"
    assert len(_cover_jobs(cenv)) == 1


async def test_done_job_makes_four_ready_items_with_previews(cenv):
    rid = await _ready_set(cenv)
    covers = await _covers(cenv, rid)
    assert covers["price_shannons"] == COVER_PRICE
    assert covers["items"] == [
        {"index": i, "state": "ready", "preview_url": f"{BASE}/files/{rid}-c{i}-preview.jpg",
         "payment_hash": None, "blob_url": None} for i in range(4)]
    job_dir = Path(cenv.broker.workdir) / "job1" / "cover"  # job0 was the song
    for i in range(4):
        r = await cenv.client.get(f"/files/{rid}-c{i}-preview.jpg")
        assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
        preview = Image.open(io.BytesIO(r.content))
        assert preview.format == "JPEG" and preview.size == (320, 320)
        # A plain downscale, saved the same way, differs from the preview where the watermark is
        # drawn: a few percent of the pixels change by far more than JPEG noise.
        def plain(resample):
            buf = io.BytesIO()
            with Image.open(job_dir / f"{i}.png") as src:
                src.convert("RGB").resize((320, 320), resample).save(buf, "JPEG", quality=80)
            return Image.open(buf).convert("L")
        lanczos, bicubic = plain(Image.Resampling.LANCZOS), plain(Image.Resampling.BICUBIC)
        # Control: two unwatermarked downscales made differently stay under the bound, so the
        # bound is above resampling and JPEG noise and only the watermark can cross it.
        assert _changed(lanczos, bicubic) < 0.003 * 320 * 320
        assert _changed(preview.convert("L"), lanczos) > 0.03 * 320 * 320
        # the private full-size copy is kept outside the served directory
        cover = cenv.svc.covers.store.get(rid, i)
        assert Path(cover.plain_path).parent == cenv.svc.work_dir
        assert Path(cover.plain_path).read_bytes() == (job_dir / f"{i}.png").read_bytes()


async def test_failed_job_marks_set_failed_and_second_failure_is_final(cenv):
    cenv.broker.cover_fail = True
    req = await cenv.settled_request()
    rid = req["id"]
    assert (await cenv.client.post(f"/requests/{rid}/covers")).status_code == 200
    await cenv.svc.tick()
    assert await _covers(cenv, rid) == {"state": "failed", "price_shannons": COVER_PRICE,
                                        "items": []}
    r = await cenv.client.post(f"/requests/{rid}/covers")  # the one retry
    assert r.status_code == 200 and r.json()["state"] == "making"
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "unavailable"
    r = await cenv.client.post(f"/requests/{rid}/covers")
    assert r.status_code == 409 and r.json() == {"reason": "covers_unavailable"}
    assert len(_cover_jobs(cenv)) == 2


async def test_lost_job_or_restart_fails_the_set(cenv):
    cenv.broker.cover_hold = True
    req = await cenv.settled_request()
    rid = req["id"]
    await cenv.client.post(f"/requests/{rid}/covers")
    cenv.build()  # a restart: the broker job id lived only in memory
    cenv.svc.requeue_on_startup()
    assert (await _covers(cenv, rid))["state"] == "failed"
    await cenv.client.post(f"/requests/{rid}/covers")
    cenv.broker.forget = True  # the broker restarted and forgot the job
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "unavailable"


async def test_broker_down_at_start_costs_nothing(cenv):
    req = await cenv.settled_request()
    rid = req["id"]
    cenv.broker.submit_fails = True
    for _ in range(cenv.cfg.covers_per_ip_per_hour + 1):
        r = await cenv.client.post(f"/requests/{rid}/covers")
        assert r.status_code == 503 and r.json() == {"reason": "broker_unavailable"}
    assert (await _covers(cenv, rid))["state"] == "none"
    cenv.broker.submit_fails = False
    r = await cenv.client.post(f"/requests/{rid}/covers")
    assert r.status_code == 200 and r.json()["state"] == "making"


async def test_transient_broker_error_keeps_the_set_making(cenv):
    req = await cenv.settled_request()
    rid = req["id"]
    await cenv.client.post(f"/requests/{rid}/covers")

    async def down(_job):
        raise BrokerError("connection refused")

    real = cenv.broker.status
    cenv.broker.status = down
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "making"
    cenv.broker.status = real
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "ready"


async def test_view_never_contains_k_or_plain_path(cenv):
    rid = await _ready_set(cenv)
    store = cenv.svc.covers.store
    k = crypto.new_key()
    store.set_invoice(rid, 1, k, crypto.payment_hash(k), str(cenv.svc.data_dir / f"{rid}-c1.muc"),
                      invoice_address="fibt1cover")
    r = await cenv.client.get(f"/requests/{rid}")
    text = r.text
    assert k.hex() not in text.lower()
    assert ".work" not in text and ".png" not in text and "plain" not in text
    for c in store.covers(rid):
        assert c.plain_path not in text
    item = r.json()["covers"]["items"][1]
    assert item == {"index": 1, "state": "invoiced",
                    "preview_url": f"{BASE}/files/{rid}-c1-preview.jpg",
                    "payment_hash": crypto.payment_hash(k),
                    "blob_url": f"{BASE}/files/{rid}-c1.muc"}


async def test_cover_limit_per_ip(cenv):
    clock = _Clock()
    cenv.svc.covers._now = clock
    cenv.broker.cover_hold = True
    limit = cenv.cfg.covers_per_ip_per_hour
    assert limit == 6
    rids = [(await cenv.settled_request())["id"] for _ in range(limit + 2)]
    for rid in rids[:limit]:
        assert (await cenv.client.post(f"/requests/{rid}/covers")).status_code == 200
    # asking again about a set that exists is free
    assert (await cenv.client.post(f"/requests/{rids[0]}/covers")).status_code == 200
    r = await cenv.client.post(f"/requests/{rids[limit]}/covers")
    assert r.status_code == 429 and r.json() == {"reason": "cover_limit"}
    assert (await _covers(cenv, rids[limit]))["state"] == "none"
    r = await cenv.client.post(f"/requests/{rids[limit]}/covers",
                               headers={"cf-connecting-ip": "203.0.113.9"})
    assert r.status_code == 200  # another client is not affected
    clock.t += 3600
    assert (await cenv.client.post(f"/requests/{rids[limit + 1]}/covers")).status_code == 200
    assert len(_cover_jobs(cenv)) == limit + 2


async def test_files_serves_preview_but_not_plain_or_out_of_range_index(cenv):
    rid = await _ready_set(cenv)
    data = cenv.svc.data_dir
    (data / f"{rid}-c0.muc").write_bytes(b"MUC1 ciphertext")
    (data / f"{rid}-c4-preview.jpg").write_bytes(b"not one of ours")
    (data / f"{rid}-c0.png").write_bytes(b"clear image")
    r = await cenv.client.get(f"/files/{rid}-c0-preview.jpg")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    r = await cenv.client.get(f"/files/{rid}-c0.muc")
    assert r.status_code == 200 and r.headers["content-type"] == "application/octet-stream"
    for name in (f"{rid}-c4-preview.jpg", f"{rid}-c0.png", f"{rid}-c0-preview.png",
                 f"{rid}-c0.jpg", f"{rid}-c00-preview.jpg", f"{rid.upper()}-c0-preview.jpg",
                 f".work%2F{rid}-c0.png", f"..%2F.work%2F{rid}-c0.png", f"{rid}-c-1.muc",
                 f"{rid}-c0-preview.jpg%00", f"{'0' * 32}-c0-preview.jpg"):
        r = await cenv.client.get(f"/files/{name}")
        assert r.status_code == 404, name
    plain = Path(cenv.svc.covers.store.get(rid, 0).plain_path)
    assert plain.is_file()
    r = await cenv.client.get(f"/files/{plain.name}")
    assert r.status_code == 404


async def test_info_reports_cover_price(cenv):
    assert (await cenv.client.get("/info")).json()["cover_price_shannons"] == COVER_PRICE
    cenv.cfg.cover_price_shannons = 0
    assert (await cenv.client.get("/info")).json()["cover_price_shannons"] == 0


async def test_retry_render_leaves_an_invoiced_option_alone(cenv):
    req = await cenv.settled_request()
    rid = req["id"]
    store = cenv.svc.covers.store
    data = cenv.svc.data_dir
    # A first attempt that delivered option 0, which was then invoiced, before the set failed.
    store.start_set(rid)
    old_preview = data / f"{rid}-c0-preview.jpg"
    old_preview.write_bytes(b"the preview the buyer saw")
    store.mark_ready(rid, 0, old_preview, cenv.svc.work_dir / f"{rid}-c0.png")
    k = crypto.new_key()
    store.set_invoice(rid, 0, k, crypto.payment_hash(k), data / f"{rid}-c0.muc")
    store.mark_set_failed(rid)
    r = await cenv.client.post(f"/requests/{rid}/covers")
    assert r.status_code == 200 and r.json()["state"] == "making"
    await cenv.svc.tick()
    covers = await _covers(cenv, rid)
    assert covers["state"] == "ready"
    assert [i["state"] for i in covers["items"]] == ["invoiced", "ready", "ready", "ready"]
    assert old_preview.read_bytes() == b"the preview the buyer saw"
    assert store.key(rid, 0) == k


def test_image_preview_keeps_aspect_and_refuses_non_images(tmp_path):
    src = tmp_path / "wide.png"
    Image.new("RGB", (800, 400), (10, 120, 200)).save(src)
    out = Image.open(io.BytesIO(make_image_preview(src)))
    assert (out.format, out.size) == ("JPEG", (320, 160))
    bad = tmp_path / "bad.png"
    bad.write_bytes(b"not an image")
    with pytest.raises(MediaError):
        make_image_preview(bad)
    with pytest.raises(MediaError):
        make_image_preview(tmp_path / "missing.png")


async def _making_with_broker_down(env, clock):
    env.svc.covers._now = clock
    env.broker.cover_hold = True
    req = await env.settled_request()
    rid = req["id"]
    assert (await env.client.post(f"/requests/{rid}/covers")).status_code == 200
    real = env.broker.status

    async def down(_job):
        raise BrokerError("connection refused")

    def set_down(is_down: bool):
        env.broker.status = down if is_down else real

    set_down(True)
    return rid, set_down


async def test_broker_unreachable_past_the_loss_bound_fails_the_set(cenv):
    clock = _Clock()
    rid, _ = await _making_with_broker_down(cenv, clock)
    await cenv.svc.tick()  # first failure: the clock starts
    clock.t += service.BROKER_LOSS_S - 1
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "making"
    clock.t += 2
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "failed"  # the one retry is left
    r = await cenv.client.post(f"/requests/{rid}/covers")
    assert r.status_code == 200 and r.json()["state"] == "making"


async def test_a_successful_status_call_resets_the_broker_loss_clock(cenv):
    clock = _Clock()
    rid, set_down = await _making_with_broker_down(cenv, clock)
    await cenv.svc.tick()
    clock.t += service.BROKER_LOSS_S - 1
    set_down(False)
    await cenv.svc.tick()  # answered: still running
    set_down(True)
    await cenv.svc.tick()  # failing again: a fresh clock
    clock.t += service.BROKER_LOSS_S - 1
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "making"


async def test_start_cancelled_during_submit_leaves_no_set_and_costs_nothing(cenv):
    req = await cenv.settled_request()
    rid = req["id"]
    real = cenv.broker.submit

    async def cancelled(*_a, **_k):
        raise asyncio.CancelledError

    cenv.broker.submit = cancelled
    for _ in range(cenv.cfg.covers_per_ip_per_hour + 1):
        with pytest.raises(asyncio.CancelledError):
            await cenv.svc.covers.start(rid, "client")
    assert (await _covers(cenv, rid))["state"] == "none"
    cenv.broker.submit = real
    cenv.broker.cover_fail = True
    assert (await cenv.svc.covers.start(rid, "client"))["state"] == "making"
    await cenv.svc.tick()
    assert (await _covers(cenv, rid))["state"] == "failed"  # attempt 1 failed: retry is left


async def test_cover_files_are_not_cached_and_song_files_are_unchanged(cenv):
    rid = await _ready_set(cenv)
    r = await cenv.client.get(f"/files/{rid}-c0-preview.jpg")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    (cenv.svc.data_dir / f"{rid}-c0.muc").write_bytes(b"MUC1 ciphertext")
    r = await cenv.client.get(f"/files/{rid}-c0.muc")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    songs = [p.name for p in cenv.svc.data_dir.iterdir()
             if p.is_file() and service._FILE_NAME.match(p.name)]
    assert songs
    for name in songs:
        r = await cenv.client.get(f"/files/{name}")
        assert r.status_code == 200 and "cache-control" not in r.headers, name
