- **Teams bots stay in a meeting that is still talking, and record it whichever way Teams plays it (#27).**
  On Teams' newer media stack a call can play through Teams' own renderer or through the WebRTC tracks,
  and can move from one to the other once it becomes a group call. The bot recorded only one of them in
  each path, so in Attend prod a 6-person meeting was captured as silence and the bot left after 40
  minutes with the quiet notice. The live capture and the recording now both take the renderer beside
  the tracks. An active RTP source in the call also counts as someone talking, so the 40-minute quiet
  rule no longer fires while people speak. `[vexabrowser] element-level` log lines show each page media
  element's level beside the renderer's.
