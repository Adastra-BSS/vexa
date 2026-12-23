# @vexa/acs-join - a Teams meeting joined through Azure Communication Services

_meetings/ · module · meeting link + ACS credential → join, `recording.v1` chunks, speakers, roster, chat._

Joins one Teams meeting as an ACS participant (`External` to Teams), with Microsoft's calling SDK in a
page of its own instead of the Teams web client. The bot is muted and needs neither a
display nor a sound server. Its camera is off, or shows one still picture (`picture`) from admission on;
a meeting that takes no video gets the bot without it, and `call_fault {stage: camera}` says why.

Two halves, one protocol ([`src/protocol.ts`](src/protocol.ts)):

- **The call page** ([`src/page/main.ts`](src/page/main.ts), bundled to `dist/page.bundle.js`) runs the
  SDKs in headless chromium and reports facts: call states with their codes, who is there and speaking,
  the loudness of the mix, recording chunks, chat messages. It decides nothing.
- **Node** decides what they mean:

| File | Role |
|---|---|
| `client.ts` | the join through the lobby, the end of the call, billed seat time |
| `call-end.ts` | the table from Microsoft's end codes to removed / ended / connection lost; an unmapped code is a normal end only when the call had been empty and silent for 30 s |
| `capture.ts` | recording, speaker turns, presence and the audio level, into the host's sinks |
| `chat.ts` | the call's chat thread: live messages plus a 5 s poll, each delivered once |
| `check.ts` | one join with nothing recorded, and a verdict: `pass`, `client_type_blocked`, `refused`, `timeout` |
| `browser.ts`, `call-page.ts` | the headless browser, and the page served to it from memory |

A bot that can no longer do its work in the call ends it as `connection_lost`, with `call_lost {reason}` in
the log: `page_hung` (no event from the page for 30 s), `capture_failed` (three starts failed) or
`recorder_stopped`. Sound the SDK does not have yet is asked for every 2 s (`call_fault {stage: audio}`, once
per stream). `capture_deaf` says that people were marked as speaking for 30 s in all without a sound; the bot
stays, and `capture_hears_again` follows when sound returns.

What it does not do: recording video, in-call transcription, speaking.

## Pins
Teams accepts or refuses a client by its SDK, so `@azure/communication-*` are pinned to exact versions,
are declared and imported in this package only, are announced by the Helm chart's
`vexa.ai/acs-calling-sdk` annotation (`scripts/check-sdk-pins.mjs` checks all three), and move together with
the chromium version in the bot's Dockerfile. A move is proven by a real join before it is released.

## Surface
`createAcsMeetingClient` · `checkAcsJoin` · `launchCallBrowser` (+ types `AcsMeetingClientOptions`,
`AcsMeetingClient`, `AcsCredential`, `AcsCheckResult`, `AcsCheckVerdict`, `CallBrowser`).
Front door: [`src/index.ts`](src/index.ts).

## Verify
`pnpm --filter @vexa/acs-join run build` then `pnpm --filter @vexa/acs-join test`. The Node half is tested
over a fake page. `call-page.boundary.test.ts` runs the built page in a real headless chromium, without a
call, and says so when it has to skip. `call-page-incidents.boundary.test.ts` does the same over a stand-in for the
SDK (`page/stand-in-sdk.ts`) and plays sound and hang failures. The join itself is only provable in a real meeting.
Covered by `gate:node`, `gate:isolation`, `gate:exports`, `gate:readme`.
