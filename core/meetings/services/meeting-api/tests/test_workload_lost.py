"""An active bot whose workload is taken away ends `failed` / `active` / `workload_lost`.

Two producers, both driven through the shipped handlers over ASGI:

* the runtime's terminal callback (``POST /runtime/callback``) for a bot that could not report - its
  ``stopReason`` (``lost`` / ``failed`` / ``oom``) says the capture was cut off;
* the bot's own terminal (``POST /bots/internal/callback/lifecycle``) - ``completed`` + ``terminated``,
  a signal that ended its active phase with no user stop behind it.

The negative controls hold the rest still: a clean runtime exit and a bot's own leave stay
``completed``, a user stop stays ``stopped``, and a bot lost before it was admitted stays ``failed`` at
the stage it died in.
"""
from __future__ import annotations

import asyncio

import httpx
import pytest

from meeting_api import create_app
from meeting_api.bot_spawn.fakes import InMemoryMeetingRepo

LIFECYCLE = "/bots/internal/callback/lifecycle"
RUNTIME = "/runtime/callback"


async def _seed(repo: InMemoryMeetingRepo) -> dict:
    m = await repo.create_meeting(user_id=1, platform="google_meet", native_meeting_id="m1", data={})
    await repo.create_session(meeting_id=m["id"], session_uid="sess-uid")
    await repo.set_bot_container(meeting_id=m["id"], bot_container_id="wl-1")
    repo.set_status(m["id"], "requested")
    return m


def _asgi(app) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://tsrv")


def _run(callbacks: tuple[str, ...], terminal: tuple[str, dict], *, user_stop: bool = False) -> dict:
    """Walk the bot through ``callbacks``, optionally press stop, then deliver ``terminal`` - a
    ``(path, body)`` pair - and return the meeting row."""
    async def scenario():
        repo = InMemoryMeetingRepo()
        m = await _seed(repo)
        app = create_app(meeting_repo=repo)
        async with _asgi(app) as c:
            for status in callbacks:
                r = await c.post(LIFECYCLE, json={"connection_id": "sess-uid", "status": status})
                assert r.status_code == 200, r.text
            if user_stop:
                repo.set_status(m["id"], "stopping")
                repo._meetings[m["id"]]["data"]["stop_requested"] = True
            path, body = terminal
            r = await c.post(path, json=body)
            assert r.status_code == 200, r.text
        return repo._meetings[m["id"]]

    return asyncio.run(scenario())


def _runtime(stop_reason: str | None) -> tuple[str, dict]:
    body = {"workloadId": "wl-1", "state": "stopped"}
    if stop_reason is not None:
        body["stopReason"] = stop_reason
    return RUNTIME, body


def _bot_completed(reason: str) -> tuple[str, dict]:
    return LIFECYCLE, {"connection_id": "sess-uid", "status": "completed",
                       "completion_reason": reason, "exit_code": 0}


def _ending(row: dict) -> tuple:
    data = row["data"]
    return row["status"], data.get("failure_stage"), data.get("completion_reason")


# ── runtime callback ────────────────────────────────────────────────────────


@pytest.mark.parametrize("stop_reason", ["lost", "failed", "oom"])
def test_an_active_bot_the_runtime_lost_fails_as_workload_lost(stop_reason):
    row = _run(("joining", "active"), _runtime(stop_reason))

    assert _ending(row) == ("failed", "active", "workload_lost")


@pytest.mark.parametrize("stop_reason", ["completed", "stopped", "idle_timeout", "max_lifetime", None])
def test_an_active_bot_the_runtime_did_not_cut_off_still_completes(stop_reason):
    row = _run(("joining", "active"), _runtime(stop_reason))

    assert _ending(row) == ("completed", None, "left_alone")


def test_a_lost_workload_after_a_user_stop_is_still_a_stop():
    row = _run(("joining", "active"), _runtime("lost"), user_stop=True)

    assert _ending(row) == ("completed", None, "stopped")


def test_a_workload_lost_before_the_bot_reported_fails_at_requested():
    row = _run((), _runtime("lost"))

    assert _ending(row) == ("failed", "requested", "join_failure")


def test_a_workload_lost_while_joining_fails_at_joining():
    row = _run(("joining",), _runtime("lost"))

    assert _ending(row) == ("failed", "joining", "join_failure")


# ── the bot's own terminal ──────────────────────────────────────────────────


def test_a_bot_terminated_with_no_user_stop_fails_as_workload_lost():
    row = _run(("joining", "active"), _bot_completed("terminated"))

    assert _ending(row) == ("failed", "active", "workload_lost")
    trail = row["data"]["status_transition"]
    assert (trail[-1]["from"], trail[-1]["to"], trail[-1]["completion_reason"]) == (
        "active", "failed", "workload_lost")


def test_a_bot_terminated_after_a_user_stop_completes_as_stopped():
    row = _run(("joining", "active"), _bot_completed("terminated"), user_stop=True)

    assert _ending(row) == ("completed", None, "stopped")


@pytest.mark.parametrize("reason", ["stopped", "left_alone", "evicted", "max_bot_time_exceeded"])
def test_a_bot_that_left_on_its_own_still_completes(reason):
    row = _run(("joining", "active"), _bot_completed(reason))

    assert _ending(row) == ("completed", None, reason)


def test_the_runtime_callback_after_a_terminated_bot_changes_nothing():
    """The bot reports first (it left on SIGTERM), then its Pod goes and the runtime reports `lost`:
    the meeting is already terminal, so the second report is a no-op."""
    async def scenario():
        repo = InMemoryMeetingRepo()
        m = await _seed(repo)
        app = create_app(meeting_repo=repo)
        async with _asgi(app) as c:
            for status in ("joining", "active"):
                await c.post(LIFECYCLE, json={"connection_id": "sess-uid", "status": status})
            path, body = _bot_completed("terminated")
            await c.post(path, json=body)
            path, body = _runtime("lost")
            r = await c.post(path, json=body)
            assert r.status_code == 200, r.text
        return repo._meetings[m["id"]]

    row = asyncio.run(scenario())

    assert _ending(row) == ("failed", "active", "workload_lost")
    assert [t["to"] for t in row["data"]["status_transition"]].count("failed") == 1
