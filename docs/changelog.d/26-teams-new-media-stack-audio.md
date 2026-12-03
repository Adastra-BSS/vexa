- **Teams bots record the meeting again on Teams' newer media stack (#26).** Since 2026-12-02 Teams
  puts some guest joins on a stack that decodes audio itself in a WASM worklet and plays it through
  its own renderer, so the WebRTC tracks the bot recorded carried silence. In Attend prod those bots
  captured nothing and left with the quiet notice. The bot now launches Chromium with
  `SharedArrayBuffer` enabled, which that decoder needs and the guest page never gets, and records
  Teams' renderer output whenever the page builds one. Joins on the older stack are captured as
  before. `[vexabrowser] media-path` and `render-tap` log lines show which stack a join used and
  whether its audio was tapped.
