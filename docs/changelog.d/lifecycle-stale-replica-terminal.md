- **A meeting whose callbacks were split across meeting-api replicas ends at the stage it reached.**
  Each replica keeps its own in-memory lifecycle record. A bot's terminal that landed on a replica
  which had missed the later hops was judged from that replica's stale status: a bot admitted on
  another replica was recorded `failed` at `joining`, read as never served (so eligible for another
  auto-join dispatch), and the stored `status_transition` lost the other replica's hops. A terminal
  now takes the persisted status and trail when they are further along than the replica's own, and a
  lagging read still never moves a record back. The same rule keeps a terminal another replica already
  wrote: a different terminal on the stale replica is refused (409), the same one replayed is a no-op.
