# acs_identity

Gives each bot that joins Teams through Azure Communication Services (ACS) its own ACS user and
access token, and deletes the user when the meeting ends. The bot never holds a credential that can
create identities: it presents its MeetingToken and gets a token for its own meeting only.

Public surface: `meeting_api.acs_identity`.

- `GET /internal/bots/acs-credential` with `Authorization: Bearer <MeetingToken>` answers
  `{token, user_id, endpoint, expires_on}`. The token lasts 24 hours and has the `voip` and `chat`
  scopes. 401: the MeetingToken is not valid. 404: the meeting is unknown or over. 503: ACS is not
  configured, or did not answer.
- One user per meeting: `meeting.data.acs_user_id`. Of two first calls at once, the one that stores
  its user under the row lock wins; the other deletes the user it made.
- The user is deleted, which also revokes its tokens, when the terminal lifecycle event lands. The
  stop-reconcile pass deletes what that missed: ended meetings that still hold `acs_user_id`.
- Calls to ACS are not retried here. The bot asks again within its lobby lead, and the reconcile pass
  comes round again. ACS throttling (429) is logged as `acs_identity_throttled`.

- `python -m meeting_api.acs_identity.check_meeting start --meeting-url <link> --bot-name <name>` opens a
  meeting nobody owns and prints the invocation for a bot in `BOT_MODE=acs_check`; `end` closes it. A
  deploy uses it to prove that this ACS resource gets a bot into a Teams meeting.

Configuration: `ACS_ENDPOINT` and `ACS_CLIENT_ID`, the client id of the managed identity the pod's
workload identity token is exchanged for. Both are needed; without them the route answers 503.
