import json

import httpx
import pytest
import respx

from mucelent_provider.broker_client import BrokerClient, BrokerError, JobNotFound, JobStatus

URL = "http://127.0.0.1:8300"


@respx.mock
async def test_submit_posts_kind_and_params():
    route = respx.post(f"{URL}/jobs").mock(return_value=httpx.Response(200, json={"id": "j1"}))
    assert await BrokerClient(URL).submit("song", {"style": "pop"}) == "j1"
    assert json.loads(route.calls.last.request.content) == {"kind": "song", "params": {"style": "pop"}}


@respx.mock
async def test_status_parses_job_status():
    respx.get(f"{URL}/jobs/j1").mock(return_value=httpx.Response(200, json={
        "state": "done", "queue_position": 0, "eta_s": 0, "result_path": "/x.wav", "error": None}))
    st = await BrokerClient(URL).status("j1")
    assert st == JobStatus("done", 0, 0, "/x.wav", None)
    with pytest.raises(AttributeError):
        st.state = "failed"  # frozen


@respx.mock
async def test_status_404_is_job_not_found():
    respx.get(f"{URL}/jobs/gone").mock(return_value=httpx.Response(404, json={}))
    with pytest.raises(JobNotFound):
        await BrokerClient(URL).status("gone")


@respx.mock
async def test_eta_and_transport_errors():
    respx.get(f"{URL}/eta").mock(return_value=httpx.Response(200, json={"eta_s": 42}))
    assert await BrokerClient(URL).queue_eta_s() == 42
    respx.post(f"{URL}/jobs").mock(side_effect=httpx.ConnectError("down"))
    with pytest.raises(BrokerError):
        await BrokerClient(URL).submit("lyrics", {})
    respx.get(f"{URL}/jobs/bad").mock(return_value=httpx.Response(200, json={"state": "weird"}))
    with pytest.raises(BrokerError):
        await BrokerClient(URL).status("bad")


@respx.mock
async def test_queued_lyrics_reads_queued_counts():
    respx.get(f"{URL}/eta").mock(return_value=httpx.Response(
        200, json={"eta_s": 42, "queued": {"lyrics": 3, "song": 1}}))
    assert await BrokerClient(URL).queue_load() == (42, 3)


@respx.mock
async def test_queued_lyrics_missing_counts_is_zero_but_bad_counts_are_errors():
    respx.get(f"{URL}/eta").mock(return_value=httpx.Response(200, json={"eta_s": 5}))
    assert await BrokerClient(URL).queue_load() == (5, 0)
    respx.get(f"{URL}/eta").mock(return_value=httpx.Response(
        200, json={"eta_s": 5, "queued": {"lyrics": "x"}}))
    with pytest.raises(BrokerError):
        await BrokerClient(URL).queue_load()
