"""The two seams of the ACS identity service: the ACS resource, and the meeting row."""
from __future__ import annotations

from typing import Optional, Protocol, runtime_checkable


class AcsUnavailable(Exception):
    """ACS did not do what was asked: not reachable, refused, or throttled (``throttled``)."""

    def __init__(self, detail: str, *, throttled: bool = False):
        super().__init__(detail)
        self.throttled = throttled


@runtime_checkable
class AcsIdentityClient(Protocol):
    """The ACS identity API. Every method raises ``AcsUnavailable`` when ACS does not comply."""

    async def create_user(self) -> str:
        """Create an ACS user and return its id."""
        ...

    async def issue_token(self, user_id: str) -> tuple[str, str]:
        """A 24 h token for calls and chat: ``(token, expires_on)``, the expiry as ISO 8601."""
        ...

    async def delete_user(self, user_id: str) -> None:
        """Delete the user, which revokes its tokens. A user that is already gone is a success."""
        ...


@runtime_checkable
class AcsUserRepo(Protocol):
    """The part of the meeting repo that keeps ``meeting.data.acs_user_id``."""

    async def get_meeting(self, meeting_id: int) -> Optional[dict]:
        ...

    async def attach_acs_user(self, *, meeting_id: int, acs_user_id: str) -> Optional[str]:
        """Store the user unless the meeting already has one, under the row lock. Returns the user the
        meeting has now, or ``None`` when the meeting is unknown or over."""
        ...

    async def detach_acs_user(self, *, meeting_id: int, acs_user_id: str) -> None:
        """Drop ``acs_user_id`` if it still names this user."""
        ...

    async def list_ended_with_acs_user(self, *, limit: int) -> list[int]:
        """Ids of completed or failed meetings that still hold ``acs_user_id``, oldest first."""
        ...
