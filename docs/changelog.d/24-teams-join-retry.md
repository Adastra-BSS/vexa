- **A Teams bot whose pre-join page never loads tries again instead of losing the meeting (#24).**
  In Attend prod 16 bots ended `join_failure` between 2026-11-12 and 2026-11-27, 14 of them after
  the pre-join page did not render within 45 s. The bot now gives the pre-join 25 s, then reopens
  the meeting link and joins once more in the same pod. A denial, a lobby timeout, a sign-in
  redirect and anything after `awaiting_admission` are never retried. Each attempt logs one
  `teams_join_attempt` record, so the logs show how often the retry fires and whether it saved the
  meeting.
