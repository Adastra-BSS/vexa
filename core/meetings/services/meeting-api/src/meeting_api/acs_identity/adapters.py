"""The ACS identity API over the Azure SDK, authenticated with the pod's workload identity."""
from __future__ import annotations

import asyncio
import os
from datetime import timedelta
from typing import Any, Callable, Optional

from .ports import AcsUnavailable, AcsUserRepo
from .service import AcsIdentityService

#: The longest an ACS token can live. It has to outlast the lobby and the bot's 12 h cap, because a
#: bot in a call does not fetch another one.
TOKEN_LIFETIME = timedelta(hours=24)
TOKEN_SCOPES = ("voip", "chat")

_CONNECT_TIMEOUT_S = 5
_READ_TIMEOUT_S = 5


class SdkAcsIdentityClient:
    """``AcsIdentityClient`` over ``azure.communication.identity``. The SDK client blocks, so every
    call runs in a worker thread. It is built on first use: a pod without the workload identity
    environment then answers 503 for ACS bots instead of failing to boot for every bot."""

    def __init__(self, build: Callable[[], Any]):
        self._build = build
        self._sdk: Any = None

    async def create_user(self) -> str:
        user = await self._call(lambda sdk: sdk.create_user())
        return user.properties["id"]

    async def issue_token(self, user_id: str) -> tuple[str, str]:
        token = await self._call(lambda sdk: sdk.get_token(
            _user(user_id), list(TOKEN_SCOPES), token_expires_in=TOKEN_LIFETIME,
        ))
        return token.token, str(token.expires_on)

    async def delete_user(self, user_id: str) -> None:
        await self._call(lambda sdk: sdk.delete_user(_user(user_id)), gone_is_ok=True)

    async def _call(self, fn: Callable[[Any], Any], *, gone_is_ok: bool = False) -> Any:
        def run() -> Any:
            if self._sdk is None:
                self._sdk = self._build()
            return fn(self._sdk)

        try:
            return await asyncio.to_thread(run)
        except Exception as e:  # noqa: BLE001 - the port has one error, whatever the SDK raised
            status = getattr(e, "status_code", None)
            if gone_is_ok and status == 404:
                return None
            raise AcsUnavailable(
                f"{type(e).__name__} (status {status})", throttled=status == 429
            ) from e


def _user(user_id: str) -> Any:
    from azure.communication.identity import CommunicationUserIdentifier

    return CommunicationUserIdentifier(user_id)


def build_acs_identity_from_env(repo: AcsUserRepo) -> Optional[AcsIdentityService]:
    """The service for this deployment's ACS resource, or ``None`` unless both keys are set."""
    endpoint = (os.getenv("ACS_ENDPOINT") or "").strip()
    client_id = (os.getenv("ACS_CLIENT_ID") or "").strip()
    if not (endpoint and client_id):
        return None

    def build() -> Any:
        from azure.communication.identity import CommunicationIdentityClient
        from azure.identity import WorkloadIdentityCredential

        # No SDK retries: they would hide a throttle and hold the bot's request open.
        return CommunicationIdentityClient(
            endpoint, WorkloadIdentityCredential(client_id=client_id),
            retry_total=0, connection_timeout=_CONNECT_TIMEOUT_S, read_timeout=_READ_TIMEOUT_S,
        )

    return AcsIdentityService(repo, SdkAcsIdentityClient(build), endpoint=endpoint)
