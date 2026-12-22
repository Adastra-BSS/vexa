- **Google Meet bots answer chat commands and say why they leave.** With `runtime.chatHelp` set,
  anyone in a Meet meeting can write `attend help`, `attend leave` or `attend discard` in the
  in-call chat, as in Teams, and gets the same replies in plain text. A Meet bot that leaves on its
  own for quiet or for the maximum time posts the leave notice first. The bot reads only messages
  written after it joined, and Meet chat never enters the transcript. `attend discard` now also
  stops the video recording's upload, which Meet alone has. Every 30 s the bot logs a `[GmeetChat]
  health` line with message counts only, never what people wrote. `runtime.chatKeepalive` applies
  to Meet as the pointer nudge only.
