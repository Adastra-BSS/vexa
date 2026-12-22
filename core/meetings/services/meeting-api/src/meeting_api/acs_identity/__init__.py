"""One ACS user and token per meeting, for bots that join Teams through Azure Communication Services.

Front door (P6): import from here, never a deep module path. See README.md.
"""
from .adapters import build_acs_identity_from_env
from .ports import AcsIdentityClient, AcsUnavailable, AcsUserRepo
from .router import build_router
from .service import AcsCredential, AcsIdentityService, MeetingNotLive

__all__ = [
    "AcsCredential",
    "AcsIdentityClient",
    "AcsIdentityService",
    "AcsUnavailable",
    "AcsUserRepo",
    "MeetingNotLive",
    "build_acs_identity_from_env",
    "build_router",
]
