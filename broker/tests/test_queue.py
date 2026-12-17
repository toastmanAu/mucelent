import asyncio

import pytest

from mucelent_broker.queue import JobQueue
from tests.fakes import RecBackend, Recorder


def make(tmp_path, retention_s=3600.0, clock=None, **overrides):
    rec = Recorder()
    backends = {
        k: RecBackend(k, rec, **overrides.get(k, {}))
        for k in ("lyrics", "song", "instrumental")
    }
    kw = {"clock": clock} if clock else {}
    return JobQueue(backends, tmp_path, retention_s=retention_s, **kw), rec


async def drain(q: JobQueue, ids: list[str], timeout=5.0):
    async def wait():
        while any(q.status(i).state in ("queued", "running") for i in ids):
            await asyncio.sleep(0.01)
    await asyncio.wait_for(wait(), timeout)


@pytest.fixture
async def started():
    tasks = []

    def start(q):
        tasks.append(asyncio.create_task(q.worker()))
    yield start
    for t in tasks:
        t.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def test_jobs_run_one_at_a_time(tmp_path, started):
    q, rec = make(tmp_path, song={"delay": 0.05}, lyrics={"delay": 0.05})
    ids = [q.submit("song", {}) for _ in range(3)] + [q.submit("lyrics", {})]
    started(q)
    await drain(q, ids)
    assert rec.max_active == 1


async def test_unloads_before_switching_kind(tmp_path, started):
    q, rec = make(tmp_path)
    ids = [q.submit("song", {}), q.submit("lyrics", {})]
    started(q)
    await drain(q, ids)
    assert rec.calls == ["song.load", "song.run", "song.unload", "lyrics.load", "lyrics.run"]


async def test_same_kind_back_to_back_does_not_reload(tmp_path, started):
    q, rec = make(tmp_path)
    ids = [q.submit("song", {}), q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert rec.calls == ["song.load", "song.run", "song.run"]


async def test_queue_position_and_eta(tmp_path):
    q, _ = make(tmp_path, song={"typical_s": 180})
    ids = [q.submit("song", {}) for _ in range(3)]
    sts = [q.status(i) for i in ids]
    assert [s.queue_position for s in sts] == [1, 2, 3]
    assert [s.eta_s for s in sts] == [180, 360, 540]
    assert all(s.state == "queued" for s in sts)
    assert q.eta_s() == 540


async def test_running_job_is_position_zero_and_counts_full_typical(tmp_path, started):
    q, _ = make(tmp_path, song={"typical_s": 100, "delay": 0.3}, lyrics={"typical_s": 7})
    a = q.submit("song", {})
    b = q.submit("lyrics", {})
    started(q)
    for _ in range(100):
        if q.status(a).state == "running":
            break
        await asyncio.sleep(0.01)
    sa, sb = q.status(a), q.status(b)
    assert (sa.state, sa.queue_position, sa.eta_s) == ("running", 0, 100)
    assert (sb.state, sb.queue_position, sb.eta_s) == ("queued", 1, 107)
    assert q.eta_s() == 107
    await drain(q, [a, b])
    assert q.eta_s() == 0


async def test_backend_exception_marks_job_failed_and_queue_continues(tmp_path, started):
    q, _ = make(tmp_path, song={"fail_run": True})
    bad = q.submit("song", {})
    good = q.submit("lyrics", {})
    started(q)
    await drain(q, [bad, good])
    s = q.status(bad)
    assert s.state == "failed" and s.result_path is None
    assert s.error == "x" * 500
    assert q.status(good).state == "done"


async def test_load_failure_fails_job_and_next_retries_load(tmp_path, started):
    q, rec = make(tmp_path, song={"load_failures": 1})
    a, b = q.submit("song", {}), q.submit("song", {})
    started(q)
    await drain(q, [a, b])
    assert q.status(a).state == "failed" and q.status(a).error == "load boom"
    assert q.status(b).state == "done"
    assert rec.calls == ["song.load", "song.load", "song.run"]


async def test_done_job_has_absolute_result_path_in_own_dir(tmp_path, started):
    q, _ = make(tmp_path)
    a, b = q.submit("song", {}), q.submit("song", {})
    started(q)
    await drain(q, [a, b])
    pa, pb = q.status(a).result_path, q.status(b).result_path
    assert pa != pb
    assert pa.startswith(str(tmp_path.resolve())) and pa.startswith("/")
    assert q.status(a).queue_position is None


async def test_unknown_kind_and_unknown_id(tmp_path):
    q, _ = make(tmp_path)
    with pytest.raises(ValueError):
        q.submit("video", {})
    with pytest.raises(KeyError):
        q.status("nope")


async def test_finished_jobs_dropped_after_retention(tmp_path, started):
    now = [1000.0]
    q, _ = make(tmp_path, retention_s=3600.0, clock=lambda: now[0])
    a = q.submit("song", {})
    started(q)
    await drain(q, [a])
    now[0] += 3599
    assert q.status(a).state == "done"
    now[0] += 2
    with pytest.raises(KeyError):
        q.status(a)


class _Clock:
    def __init__(self, t: float = 1000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


async def test_paid_kinds_run_ahead_of_queued_lyrics(tmp_path, started):
    q, rec = make(tmp_path)
    ids = [q.submit("lyrics", {}), q.submit("song", {}), q.submit("lyrics", {}),
           q.submit("instrumental", {})]
    started(q)
    await drain(q, ids)
    runs = [c for c in rec.calls if c.endswith(".run")]
    assert runs == ["song.run", "instrumental.run", "lyrics.run", "lyrics.run"]


async def test_queue_position_and_eta_follow_run_order(tmp_path):
    q, _ = make(tmp_path, song={"typical_s": 100}, lyrics={"typical_s": 10})
    lyr = q.submit("lyrics", {})
    song = q.submit("song", {})
    assert q.status(song).queue_position == 1 and q.status(song).eta_s == 100
    assert q.status(lyr).queue_position == 2 and q.status(lyr).eta_s == 110
    assert q.eta_s() == 110


async def test_aged_lyrics_job_is_not_starved(tmp_path):
    clock = _Clock()
    q, _ = make(tmp_path, clock=clock)
    lyr = q.submit("lyrics", {})
    clock.t += JobQueue.LYRICS_MAX_WAIT_S - 1
    q.submit("song", {})
    assert q.status(lyr).queue_position == 2
    clock.t += 1  # waited LYRICS_MAX_WAIT_S: it goes next, ahead of newer paid work
    assert q.status(lyr).queue_position == 1


def test_queued_counts_by_kind(tmp_path):
    q, _ = make(tmp_path)
    for k in ("lyrics", "lyrics", "song"):
        q.submit(k, {})
    assert q.queued_by_kind() == {"lyrics": 2, "song": 1}


async def test_failed_run_unloads_and_next_job_reloads(tmp_path, started):
    # A crashed or timed-out run leaves the runner dead; the queue must not go on believing the
    # model is resident, or every later job of that kind fails with "runner is not loaded".
    q, rec = make(tmp_path, song={"fail_run": True})
    ids = [q.submit("song", {}), q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert rec.calls == ["song.load", "song.run", "song.unload", "song.load", "song.run", "song.unload"]


GIB = 2**30


def probe_of(values):
    """A free-VRAM probe that returns each value in turn, then repeats the last one."""
    seq = list(values)
    seen = []

    def probe():
        v = seq.pop(0) if len(seq) > 1 else seq[0]
        seen.append(v)
        return v
    probe.seen = seen
    return probe


def make_vram(tmp_path, probe, wait_s=0.2, **overrides):
    rec = Recorder()
    backends = {k: RecBackend(k, rec, **overrides.get(k, {})) for k in ("lyrics", "song", "instrumental")}
    q = JobQueue(backends, tmp_path, vram_probe=probe, vram_need={"song": 12 * GIB},
                 vram_wait_s=wait_s, vram_poll_s=0.01)
    return q, rec


async def test_loads_when_enough_vram_is_free(tmp_path, started):
    q, rec = make_vram(tmp_path, probe_of([20 * GIB]))
    ids = [q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert q.status(ids[0]).state == "done" and rec.calls == ["song.load", "song.run"]


async def test_waits_for_vram_to_free_up_before_loading(tmp_path, started):
    probe = probe_of([4 * GIB, 4 * GIB, 13 * GIB])
    q, rec = make_vram(tmp_path, probe, wait_s=5.0)
    ids = [q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert q.status(ids[0]).state == "done"
    assert probe.seen[:3] == [4 * GIB, 4 * GIB, 13 * GIB]


async def test_fails_the_job_without_loading_when_vram_never_frees(tmp_path, started):
    q, rec = make_vram(tmp_path, probe_of([4 * GIB]))
    ids = [q.submit("song", {}), q.submit("lyrics", {})]
    started(q)
    await drain(q, ids)
    s = q.status(ids[0])
    assert s.state == "failed"
    assert "not enough free GPU memory" in s.error and "12.0 GiB" in s.error and "4.0 GiB" in s.error
    assert "song.load" not in rec.calls
    assert q.status(ids[1]).state == "done"  # a kind with no stated need is not held up


async def test_a_loaded_model_is_not_checked_again(tmp_path, started):
    probe = probe_of([20 * GIB, 1 * GIB])  # once loaded, the model's own use makes "free" small
    q, rec = make_vram(tmp_path, probe)
    ids = [q.submit("song", {}), q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert [q.status(i).state for i in ids] == ["done", "done"] and len(probe.seen) == 1


async def test_unreadable_vram_skips_the_check(tmp_path, started):
    q, rec = make_vram(tmp_path, probe_of([None]))
    ids = [q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert q.status(ids[0]).state == "done"


async def test_cover_is_low_priority_like_lyrics(tmp_path, started):
    rec = Recorder()
    backends = {k: RecBackend(k, rec) for k in ("lyrics", "song", "instrumental", "cover")}
    q = JobQueue(backends, tmp_path)
    ids = [q.submit("cover", {}), q.submit("song", {})]
    started(q)
    await drain(q, ids)
    assert [c for c in rec.calls if c.endswith(".run")] == ["song.run", "cover.run"]


async def test_aged_cover_job_is_not_starved(tmp_path):
    clock = _Clock()
    rec = Recorder()
    backends = {k: RecBackend(k, rec) for k in ("lyrics", "song", "instrumental", "cover")}
    q = JobQueue(backends, tmp_path, clock=clock)
    cover = q.submit("cover", {})
    clock.t += JobQueue.LYRICS_MAX_WAIT_S - 1
    q.submit("song", {})
    assert q.status(cover).queue_position == 2
    clock.t += 1  # waited LYRICS_MAX_WAIT_S: it takes its turn ahead of newer paid work
    assert q.status(cover).queue_position == 1


# ── Idle unload ───────────────────────────────────────────────────────────
# A resident model (ACE holds ~17.5 GiB and its worker busy-polls the GPU) is unloaded once
# the queue has been idle this long, so it does not hold the card between bursts of work.

def make_idle(tmp_path, idle):
    rec = Recorder()
    backends = {k: RecBackend(k, rec) for k in ("lyrics", "song")}
    return JobQueue(backends, tmp_path, idle_unload_s=idle), rec


async def wait_for_call(rec, entry, timeout=2.0):
    async def wait():
        while entry not in rec.calls:
            await asyncio.sleep(0.01)
    await asyncio.wait_for(wait(), timeout)


async def test_idle_model_is_unloaded_after_its_timeout(tmp_path, started):
    q, rec = make_idle(tmp_path, {"song": 0.05})
    ids = [q.submit("song", {})]
    started(q)
    await drain(q, ids)
    await wait_for_call(rec, "song.unload")
    assert rec.calls == ["song.load", "song.run", "song.unload"]


async def test_next_job_after_idle_unload_loads_again(tmp_path, started):
    q, rec = make_idle(tmp_path, {"song": 0.05})
    started(q)
    await drain(q, [q.submit("song", {})])
    await wait_for_call(rec, "song.unload")
    await drain(q, [q.submit("song", {})])
    assert rec.calls == ["song.load", "song.run", "song.unload", "song.load", "song.run"]


async def test_kind_without_timeout_stays_loaded(tmp_path, started):
    q, rec = make_idle(tmp_path, {"song": 0.05})
    started(q)
    await drain(q, [q.submit("lyrics", {})])
    await asyncio.sleep(0.2)
    assert rec.calls == ["lyrics.load", "lyrics.run"]


async def test_work_arriving_before_the_timeout_keeps_the_model(tmp_path, started):
    q, rec = make_idle(tmp_path, {"song": 0.3})
    started(q)
    await drain(q, [q.submit("song", {})])
    await asyncio.sleep(0.1)
    await drain(q, [q.submit("song", {})])
    assert rec.calls == ["song.load", "song.run", "song.run"]
