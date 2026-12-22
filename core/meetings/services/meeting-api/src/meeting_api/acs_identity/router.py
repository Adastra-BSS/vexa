"""``GET /internal/bots/acs-credential`` - a bot trades its MeetingToken for its ACS credential."""
from __future__ import annotations

from dataclasses import asdict
from typing import Any, Callable, Optional

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import JSONResponse

from .ports import AcsUnavailable
from .service import AcsIdentityService, MeetingNotLive


def build_router(
    service: Optional[AcsIdentityService], *, verify_token: Callable[[str], dict[str, Any]]
) -> APIRouter:
    """``verify_token`` returns a MeetingToken's claims, or raises ``ValueError``. ``service`` is
    ``None`` when ACS is not configured."""
    router = APIRouter()

    @router.get("/internal/bots/acs-credential", include_in_schema=False)
    async def acs_credential(authorization: Optional[str] = Header(default=None)) -> JSONResponse:
        meeting_id = _meeting_of(authorization, verify_token)
        if service is None:
            raise HTTPException(status_code=503, detail="ACS is not configured (ACS_ENDPOINT, ACS_CLIENT_ID)")
        try:
            credential = await service.issue(meeting_id)
        except MeetingNotLive as e:
            raise HTTPException(status_code=404, detail=str(e))
        except AcsUnavailable:
            raise HTTPException(status_code=503, detail="ACS did not issue a credential")
        return JSONResponse(asdict(credential), headers={"Cache-Control": "no-store"})

    return router


def _meeting_of(authorization: Optional[str], verify_token: Callable[[str], dict[str, Any]]) -> int:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(status_code=401, detail="Missing MeetingToken")
    try:
        return int(verify_token(token.strip())["meeting_id"])
    except (ValueError, KeyError, TypeError):
        raise HTTPException(status_code=401, detail="Invalid MeetingToken")
