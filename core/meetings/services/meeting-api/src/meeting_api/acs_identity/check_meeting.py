"""The meeting behind a deploy's ACS join check: ``python -m meeting_api.acs_identity.check_meeting``.

``start`` creates a meeting row nobody owns and prints the invocation of a bot in ``BOT_MODE=acs_check``,
whose MeetingToken gets that bot an ACS credential the way every bot gets one. ``end`` closes the row and
deletes its ACS user. No workload is started here: the deploy runs the bot. ``start`` ends whatever an
interrupted check left behind, so running it again is always safe.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from typing import Any, Optional

from ..bot_spawn.invocation import build_invocation, mint_meeting_token
from .ports import AcsUnavailable
from .service import AcsIdentityService

#: No real user has it, so the row is in nobody's meeting list.
CHECK_USER_ID = 0
CHECK_NATIVE_ID = "acs-check"
#: Longer than the bot's image pull and start on a node that has yet to be added.
TOKEN_TTL_S = 3600


async def end(repo: Any, service: Optional[AcsIdentityService]) -> int:
    """Close every open check meeting. Returns how many there were."""
    rows = await repo.find_active_rows(CHECK_USER_ID, "teams", CHECK_NATIVE_ID)
    for row in rows:
        await repo.fail_meeting(meeting_id=row["id"], reason="acs_check", failure_stage=None)
        if service is not None:
            try:
                await service.revoke(row["id"])
            except AcsUnavailable:
                pass  # logged by the service; the reconcile pass deletes the user of an ended meeting
    return len(rows)


async def start(
    repo: Any, service: Optional[AcsIdentityService], *, meeting_url: str, bot_name: str,
    meeting_api_url: str, token_secret: Optional[str] = None,
) -> dict:
    await end(repo, service)
    row = await repo.create_meeting(
        user_id=CHECK_USER_ID, platform="teams", native_meeting_id=CHECK_NATIVE_ID, data={"acs_check": True},
    )
    return build_invocation(
        meeting_id=row["id"], platform="teams", meeting_url=meeting_url, bot_name=bot_name,
        token=mint_meeting_token(
            row["id"], CHECK_USER_ID, "teams", CHECK_NATIVE_ID, ttl_seconds=TOKEN_TTL_S, secret=token_secret,
        ),
        native_meeting_id=CHECK_NATIVE_ID, connection_id=f"acs-check-{row['id']}",
        # Required by the contract; the check publishes nothing.
        redis_url="redis://unused:6379",
        meeting_api_callback_url=f"{meeting_api_url}/bots/internal/callback/lifecycle",
        transcribe_enabled=False, recording_enabled=False,
    )


async def _run(args: argparse.Namespace) -> None:
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from ..__main__ import _database_url
    from ..bot_spawn.adapters import SqlAlchemyMeetingRepo
    from ..db import build_engine
    from .adapters import build_acs_identity_from_env

    engine = build_engine(_database_url())
    try:
        repo = SqlAlchemyMeetingRepo(async_sessionmaker(engine, expire_on_commit=False))
        service = build_acs_identity_from_env(repo)
        if args.command == "end":
            await end(repo, service)
            return
        invocation = await start(
            repo, service, meeting_url=args.meeting_url, bot_name=args.bot_name,
            meeting_api_url=os.getenv("MEETING_API_URL", "http://meeting-api:8080"),
        )
        json.dump(invocation, sys.stdout, separators=(",", ":"))
    finally:
        await engine.dispose()


def main(argv: Optional[list[str]] = None) -> None:
    parser = argparse.ArgumentParser(prog="python -m meeting_api.acs_identity.check_meeting")
    commands = parser.add_subparsers(dest="command", required=True)
    begin = commands.add_parser("start", help="open the check meeting and print its bot's invocation")
    begin.add_argument("--meeting-url", required=True)
    begin.add_argument("--bot-name", required=True)
    commands.add_parser("end", help="close the check meeting and delete its ACS user")
    asyncio.run(_run(parser.parse_args(argv)))


if __name__ == "__main__":
    main()
