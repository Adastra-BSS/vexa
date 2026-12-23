"""The ACS identity of a bot that joins Teams through Azure Communication Services.

Driven over HTTP on the shipped app, with a fake ACS: a bot trades its MeetingToken for its own
meeting's user and token, one meeting never gets two users, and the user is gone once the meeting is.
"""
from __future__ import annotations

import asyncio
from datetime import timedelta
from types import SimpleNamespace

import httpx
import pytest

from meeting_api import create_app
from meeting_api.acs_identity import check_meeting
from meeting_api.acs_identity import AcsIdentityService, AcsUnavailable, build_acs_identity_from_env
from meeting_api.acs_identity import adapters
from meeting_api.bot_spawn.fakes import InMemoryMeetingRepo
from meeting_api.bot_spawn.invocation import mint_meeting_token

SECRET = "test-admin-token"
ENDPOINT = "https://acs.example"
URL = "/internal/bots/acs-credential"
CALLBACK = "/bots/internal/callback/lifecycle"


class FakeAcs:
    """An ACS resource. ``down`` is raised by every call while it is set."""

    def __init__(self):
        self.users: list[str] = []
        self.created = 0
        self.down: AcsUnavailable | None = None

    async def _reach(self):
        await asyncio.sleep(0)  # a real call yields, which is what lets two first calls overlap
        if self.down:
            raise self.down

    async def create_user(self):
        await self._reach()
        self.created += 1
        self.users.append(f"8:acs:user-{self.created}")
        return self.users[-1]

    async def issue_token(self, user_id):
        await self._reach()
        assert user_id in self.users
        return f"token-for-{user_id}", "2026-12-23T12:00:00Z"

    async def delete_user(self, user_id):
        await self._reach()
        if user_id in self.users:
            self.users.remove(user_id)


class Stack:
    def __init__(self, *, configured: bool = True):
        self.repo, self.acs = InMemoryMeetingRepo(), FakeAcs()
        self.service = AcsIdentityService(self.repo, self.acs, endpoint=ENDPOINT) if configured else None
        self.app = create_app(meeting_repo=self.repo, token_secret=SECRET, acs_identity=self.service)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://t")

    async def meeting(self, native: str = "m1") -> int:
        row = await self.repo.create_meeting(user_id=7, platform="teams", native_meeting_id=native, data={})
        await self.repo.create_session(meeting_id=row["id"], session_uid=f"sess-{row['id']}")
        return row["id"]

    async def credential(self, meeting_id: int, *, secret: str = SECRET, ttl: int = 3600):
        token = mint_meeting_token(meeting_id, 7, "teams", "m", secret=secret, ttl_seconds=ttl)
        return await self.http.get(URL, headers={"Authorization": f"Bearer {token}"})

    async def report(self, meeting_id: int, status: str, **fields):
        r = await self.http.post(CALLBACK, json={"connection_id": f"sess-{meeting_id}", "status": status, **fields})
        assert r.status_code == 200, r.text
        return r

    async def finish(self, meeting_id: int, **fields):
        await self.report(meeting_id, "joining")
        await self.report(meeting_id, "active")
        await self.report(meeting_id, "completed", completion_reason="stopped", **fields)

    def data(self, meeting_id: int) -> dict:
        return self.repo._meetings[meeting_id]["data"]


# ── issue ────────────────────────────────────────────────────────────────────────────────────────


async def test_a_bot_gets_its_meetings_credential():
    s = Stack()
    mid = await s.meeting()
    r = await s.credential(mid)
    assert r.status_code == 200
    assert r.json() == {"token": "token-for-8:acs:user-1", "user_id": "8:acs:user-1",
                        "endpoint": ENDPOINT, "expires_on": "2026-12-23T12:00:00Z"}
    assert r.headers["cache-control"] == "no-store"
    assert s.data(mid)["acs_user_id"] == "8:acs:user-1"


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", "Basic abc", "Bearer not-a-token"])
async def test_no_valid_meeting_token_is_401(header):
    s = Stack()
    await s.meeting()
    r = await s.http.get(URL, headers={} if header is None else {"Authorization": header})
    assert r.status_code == 401
    assert s.acs.created == 0


async def test_a_token_signed_elsewhere_or_expired_is_401():
    s = Stack()
    mid = await s.meeting()
    assert (await s.credential(mid, secret="other")).status_code == 401
    assert (await s.credential(mid, ttl=-10)).status_code == 401
    assert s.acs.created == 0


async def test_a_token_reaches_only_the_meeting_it_names():
    s = Stack()
    first, second = await s.meeting("a"), await s.meeting("b")
    a, b = (await s.credential(first)).json(), (await s.credential(second)).json()
    assert a["user_id"] != b["user_id"]
    # Asking for another meeting beside the token changes nothing: only the token names a meeting.
    token = mint_meeting_token(first, 7, "teams", "m", secret=SECRET)
    r = await s.http.get(URL, params={"meeting_id": second}, headers={"Authorization": f"Bearer {token}"})
    assert r.json()["user_id"] == a["user_id"]


async def test_later_calls_reuse_the_meetings_user():
    s = Stack()
    mid = await s.meeting()
    ids = {(await s.credential(mid)).json()["user_id"] for _ in range(3)}
    assert len(ids) == 1 and s.acs.created == 1


async def test_concurrent_first_calls_end_with_one_user():
    s = Stack()
    mid = await s.meeting()
    replies = await asyncio.gather(*(s.credential(mid) for _ in range(5)))
    assert {r.status_code for r in replies} == {200}
    assert {r.json()["user_id"] for r in replies} == {s.data(mid)["acs_user_id"]}
    assert s.acs.users == [s.data(mid)["acs_user_id"]], "a user that lost the race is left behind in ACS"


async def test_an_unknown_meeting_is_404():
    s = Stack()
    assert (await s.credential(999)).status_code == 404
    assert s.acs.created == 0


async def test_an_ended_meeting_is_404():
    s = Stack()
    mid = await s.meeting()
    await s.credential(mid)
    await s.finish(mid)
    assert (await s.credential(mid)).status_code == 404
    assert s.acs.users == []


async def test_a_meeting_that_ends_while_its_user_is_created_is_404_and_leaves_none():
    s = Stack()
    mid = await s.meeting()
    create = s.acs.create_user

    async def create_as_the_meeting_ends():
        user = await create()
        s.repo._meetings[mid]["status"] = "failed"
        return user

    s.acs.create_user = create_as_the_meeting_ends
    assert (await s.credential(mid)).status_code == 404
    assert s.acs.users == [] and "acs_user_id" not in s.data(mid)


async def test_unconfigured_is_503_but_a_bad_token_is_still_401():
    s = Stack(configured=False)
    mid = await s.meeting()
    assert (await s.credential(mid)).status_code == 503
    assert (await s.http.get(URL)).status_code == 401


@pytest.mark.parametrize("throttled,event", [(False, "acs_identity_failed"), (True, "acs_identity_throttled")])
async def test_acs_not_answering_is_503_and_logged(capsys, throttled, event):
    s = Stack()
    mid = await s.meeting()
    s.acs.down = AcsUnavailable("refused", throttled=throttled)
    assert (await s.credential(mid)).status_code == 503
    assert event in capsys.readouterr().out
    s.acs.down = None
    assert (await s.credential(mid)).status_code == 200


# ── revoke ───────────────────────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("terminal", [
    {"status": "completed", "completion_reason": "stopped"},
    {"status": "failed", "reason": "gone"},
])
async def test_the_terminal_event_deletes_the_user(terminal):
    s = Stack()
    mid = await s.meeting()
    await s.credential(mid)
    await s.report(mid, "joining")
    await s.report(mid, "active")
    assert len(s.acs.users) == 1
    await s.report(mid, **terminal)
    assert s.acs.users == [] and "acs_user_id" not in s.data(mid)


async def test_reconcile_deletes_what_the_terminal_event_could_not():
    s = Stack()
    ended, live = await s.meeting("a"), await s.meeting("b")
    await s.credential(ended)
    await s.credential(live)
    s.acs.down = AcsUnavailable("throttled", throttled=True)
    await s.finish(ended)  # the bot's callback still succeeds
    assert s.data(ended)["acs_user_id"]
    assert await s.service.revoke_ended() == 0

    s.acs.down = None
    assert await s.service.revoke_ended() == 1
    assert "acs_user_id" not in s.data(ended)
    assert s.acs.users == [s.data(live)["acs_user_id"]], "a live meeting keeps its user"
    assert await s.service.revoke_ended() == 0


async def test_revoke_is_idempotent():
    s = Stack()
    mid = await s.meeting()
    await s.credential(mid)
    s.acs.users.clear()  # deleted in ACS, but the row was never updated
    await s.service.revoke(mid)
    await s.service.revoke(mid)
    assert "acs_user_id" not in s.data(mid)


async def test_the_stop_reconcile_loop_revokes(monkeypatch):
    from meeting_api import __main__ as entrypoint

    monkeypatch.setenv("STOP_RECONCILE_INTERVAL_S", "0.01")
    s = Stack()
    mid = await s.meeting()
    await s.credential(mid)
    s.repo._meetings[mid]["status"] = "failed"  # ended without a terminal event reaching this app

    async def nothing_stale(**_):
        return []

    s.repo.list_stale_stopping = nothing_stale
    s.repo.list_stale_nonterminal = nothing_stale
    entrypoint._attach_background_loops(s.app, object(), None, None, s.repo, None, acs_identity=s.service)
    async with s.app.router.lifespan_context(s.app):
        for _ in range(200):
            if not s.acs.users:
                break
            await asyncio.sleep(0.01)
    assert s.acs.users == [] and "acs_user_id" not in s.data(mid)


# ── the terminal event's fields ──────────────────────────────────────────────────────────────────


async def test_join_path_and_seat_seconds_land_in_meeting_data():
    s = Stack()
    mid = await s.meeting()
    await s.finish(mid, join_path="acs", acs_seat_s=61.5)
    assert s.data(mid)["join_path"] == "acs" and s.data(mid)["acs_seat_s"] == 61.5


async def test_malformed_terminal_fields_are_dropped():
    s = Stack()
    mid = await s.meeting()
    await s.finish(mid, join_path="carrier-pigeon", acs_seat_s=-1)
    assert "join_path" not in s.data(mid) and "acs_seat_s" not in s.data(mid)


async def test_the_user_id_stays_inside():
    from meeting_api.collector.projection import SENSITIVE_OMIT_KEYS
    from meeting_api.webhooks import clean_meeting_data

    assert "acs_user_id" in SENSITIVE_OMIT_KEYS
    assert clean_meeting_data({"acs_user_id": "8:acs:x", "title": "t"}) == {"title": "t"}


# ── the SDK adapter ──────────────────────────────────────────────────────────────────────────────


@pytest.fixture
def sdk(monkeypatch):
    monkeypatch.setattr(adapters, "_user", lambda user_id: user_id)

    class Sdk:
        calls: list = []
        error: Exception | None = None

        def create_user(self):
            return SimpleNamespace(properties={"id": "8:acs:new"})

        def get_token(self, user, scopes, *, token_expires_in):
            self.calls = [(user, scopes, token_expires_in)]
            return SimpleNamespace(token="t", expires_on="2026-12-23T12:00:00Z")

        def delete_user(self, user):
            if self.error:
                raise self.error

    return Sdk()


def _http_error(status: int) -> Exception:
    error = RuntimeError("secret detail")
    error.status_code = status
    return error


async def test_a_token_lasts_a_day_and_covers_calls_and_chat(sdk):
    client = adapters.SdkAcsIdentityClient(lambda: sdk)
    assert await client.create_user() == "8:acs:new"
    assert await client.issue_token("8:acs:new") == ("t", "2026-12-23T12:00:00Z")
    ((user, scopes, lifetime),) = sdk.calls
    assert user == "8:acs:new" and set(scopes) == {"voip", "chat"} and lifetime >= timedelta(hours=24)


async def test_sdk_errors_become_one_error(sdk):
    client = adapters.SdkAcsIdentityClient(lambda: sdk)
    sdk.error = _http_error(404)
    await client.delete_user("gone")
    sdk.error = _http_error(429)
    with pytest.raises(AcsUnavailable) as e:
        await client.delete_user("x")
    assert e.value.throttled and "secret detail" not in str(e.value)

    def no_workload_identity():
        raise ValueError("no token file")

    with pytest.raises(AcsUnavailable) as e:
        await adapters.SdkAcsIdentityClient(no_workload_identity).create_user()
    assert not e.value.throttled


@pytest.mark.parametrize("env", [{}, {"ACS_ENDPOINT": ENDPOINT}, {"ACS_CLIENT_ID": "c"}, {"ACS_ENDPOINT": " ", "ACS_CLIENT_ID": "c"}])
def test_both_settings_are_needed(monkeypatch, env):
    for key in ("ACS_ENDPOINT", "ACS_CLIENT_ID"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    assert build_acs_identity_from_env(InMemoryMeetingRepo()) is None


def test_configured_builds_the_service(monkeypatch):
    monkeypatch.setenv("ACS_ENDPOINT", ENDPOINT)
    monkeypatch.setenv("ACS_CLIENT_ID", "c")
    assert isinstance(build_acs_identity_from_env(InMemoryMeetingRepo()), AcsIdentityService)


# ── the deploy's join check ──────────────────────────────────────────────────────────────────────


async def _start_check(s: Stack) -> dict:
    return await check_meeting.start(
        s.repo, s.service, meeting_url="https://teams.microsoft.com/l/meetup-join/x", bot_name="Check",
        meeting_api_url="http://meeting-api:8080", token_secret=SECRET,
    )


async def test_the_check_bot_gets_a_credential_like_any_other():
    s = Stack()
    invocation = await _start_check(s)
    r = await s.http.get(URL, headers={"Authorization": f"Bearer {invocation['token']}"})
    assert r.status_code == 200
    assert invocation["meetingUrl"].endswith("/x") and invocation["platform"] == "teams"
    assert invocation["transcribeEnabled"] is False and invocation["recordingEnabled"] is False


async def test_ending_the_check_deletes_its_user_and_its_access():
    s = Stack()
    invocation = await _start_check(s)
    headers = {"Authorization": f"Bearer {invocation['token']}"}
    user = (await s.http.get(URL, headers=headers)).json()["user_id"]
    assert await check_meeting.end(s.repo, s.service) == 1
    assert user not in s.acs.users
    assert (await s.http.get(URL, headers=headers)).status_code == 404
    assert await check_meeting.end(s.repo, s.service) == 0


async def test_a_new_check_ends_an_interrupted_one():
    s = Stack()
    first = await _start_check(s)
    second = await _start_check(s)
    assert second["meeting_id"] != first["meeting_id"]
    r = await s.http.get(URL, headers={"Authorization": f"Bearer {first['token']}"})
    assert r.status_code == 404
