"""Issue and revoke the ACS identity of one meeting's bot."""
from __future__ import annotations

from dataclasses import dataclass

from ..obs import log_event
from .ports import AcsIdentityClient, AcsUnavailable, AcsUserRepo

_TERMINAL = ("completed", "failed")
_SPAN = "acs.identity"

#: Users deleted in one reconcile pass. A backlog drains over several passes instead of holding up
#: the reconcile work that shares the loop.
REVOKE_BATCH = 50


class MeetingNotLive(Exception):
    """The meeting is unknown, or it is over: no bot of it may get a credential."""


@dataclass(frozen=True)
class AcsCredential:
    token: str
    user_id: str
    endpoint: str
    expires_on: str


class AcsIdentityService:
    def __init__(self, repo: AcsUserRepo, client: AcsIdentityClient, *, endpoint: str):
        self._repo = repo
        self._client = client
        self._endpoint = endpoint

    async def issue(self, meeting_id: int) -> AcsCredential:
        """The meeting's ACS user, created on the first call, with a fresh token.

        Raises ``MeetingNotLive`` or ``AcsUnavailable``."""
        meeting = await self._repo.get_meeting(meeting_id)
        if meeting is None or meeting.get("status") in _TERMINAL:
            raise MeetingNotLive(f"meeting {meeting_id} is unknown or over")
        try:
            user_id = (meeting.get("data") or {}).get("acs_user_id")
            if not user_id:
                user_id = await self._create_user(meeting_id)
            token, expires_on = await self._client.issue_token(user_id)
        except AcsUnavailable as e:
            _log_failure("issue", meeting_id, e)
            raise
        return AcsCredential(token=token, user_id=user_id, endpoint=self._endpoint, expires_on=expires_on)

    async def _create_user(self, meeting_id: int) -> str:
        # The row lock is taken only to store the id, never across the call to ACS: a slow ACS must
        # not hold up the recording and lifecycle writes to the same row.
        created = await self._client.create_user()
        kept = None
        try:
            kept = await self._repo.attach_acs_user(meeting_id=meeting_id, acs_user_id=created)
        finally:
            if kept != created:
                await self._delete_unused(meeting_id, created)
        if kept is None:
            raise MeetingNotLive(f"meeting {meeting_id} ended while its ACS user was created")
        return kept

    async def _delete_unused(self, meeting_id: int, user_id: str) -> None:
        try:
            await self._client.delete_user(user_id)
        except AcsUnavailable as e:
            _log_failure("delete_unused", meeting_id, e)

    async def revoke(self, meeting_id: int) -> None:
        """Delete the meeting's ACS user and forget it. Does nothing when there is none.

        Raises ``AcsUnavailable``; the id then stays on the row for the reconcile pass."""
        meeting = await self._repo.get_meeting(meeting_id)
        user_id = ((meeting or {}).get("data") or {}).get("acs_user_id")
        if not user_id:
            return
        try:
            await self._client.delete_user(user_id)
        except AcsUnavailable as e:
            _log_failure("revoke", meeting_id, e)
            raise
        await self._repo.detach_acs_user(meeting_id=meeting_id, acs_user_id=user_id)

    async def revoke_ended(self) -> int:
        """Revoke for ended meetings that still hold a user. Returns how many were revoked."""
        revoked = 0
        for meeting_id in await self._repo.list_ended_with_acs_user(limit=REVOKE_BATCH):
            try:
                await self.revoke(meeting_id)
            except AcsUnavailable:
                # The rest would meet the same refusal, and more calls prolong a throttle.
                break
            revoked += 1
        return revoked


def _log_failure(operation: str, meeting_id: int, error: AcsUnavailable) -> None:
    log_event(
        "acs_identity_throttled" if error.throttled else "acs_identity_failed",
        audience="system", level="warning", span=_SPAN, meeting_id=str(meeting_id),
        fields={"operation": operation, "error": str(error)},
    )
