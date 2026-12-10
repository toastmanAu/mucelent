import asyncio

import httpx

from mucelent_broker.app import create_app
from tests.fakes import RecBackend, Recorder


def backends():
    rec = Recorder()
    return {k: RecBackend(k, rec, typical_s=5) for k in ("lyrics", "song", "instrumental")}


async def test_http_contract_end_to_end(tmp_path):
    app = create_app(backends(), tmp_path)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://t") as c:
            r = await c.post("/jobs", json={"kind": "song", "params": {"a": 1}})
            assert r.status_code == 200
            job_id = r.json()["id"]
            assert isinstance(job_id, str) and job_id

            body = None
            for _ in range(200):
                body = (await c.get(f"/jobs/{job_id}")).json()
                if body["state"] == "done":
                    break
                await asyncio.sleep(0.01)
            assert set(body) == {"state", "queue_position", "eta_s", "result_path", "error"}
            assert body["state"] == "done"
            assert body["result_path"].startswith("/")
            assert body["error"] is None

            r = await c.get("/jobs/does-not-exist")
            assert r.status_code == 404

            eta = (await c.get("/eta")).json()
            assert eta == {"eta_s": 0, "queued": {}}


async def test_unknown_kind_is_422(tmp_path):
    app = create_app(backends(), tmp_path)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://t") as c:
            r = await c.post("/jobs", json={"kind": "video", "params": {}})
            assert r.status_code == 422
            r = await c.post("/jobs", json={"params": {}})
            assert r.status_code == 422


async def test_eta_counts_queued_jobs(tmp_path):
    app = create_app(backends(), tmp_path)
    # no lifespan: worker not running, jobs stay queued
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as c:
        for _ in range(2):
            await c.post("/jobs", json={"kind": "song", "params": {}})
        assert (await c.get("/eta")).json() == {"eta_s": 10, "queued": {"song": 2}}
        await c.post("/jobs", json={"kind": "lyrics", "params": {}})
        assert (await c.get("/eta")).json()["queued"] == {"song": 2, "lyrics": 1}
