- **A bot whose Pod is taken away mid-meeting now ends `failed`, not `completed`.**
  Before, an eviction, a drain, a `kubectl delete pod` or a node going ended an active meeting
  `completed` (`stopped` or `left_alone`), and its cut-off recording read as a normal capture. Now:
  - The runtime reports a Pod that vanished or was deleted while running (outside `stop()`) with the
    new runtime.v1 `stopReason` `lost`, with no exit code, instead of exit 0 `completed`.
  - The bot reports a signal that ends its active phase as the new lifecycle.v1 `completion_reason`
    `terminated`, with the reason text "a termination signal ended the bot while it was in the
    meeting", which becomes the meeting's `error_details`. A user stop reaches an active bot as an
    acts.v1 `leave` and still ends `stopped`.
  - meeting-api records both as `failed` with `failure_stage` `active` and the new
    `completion_reason` `workload_lost`: a bot `completed` + `terminated` with no user stop behind it,
    and a runtime `lost` / `failed` / `oom` for an active bot with no terminal of its own. A user stop
    still wins (`stopped`), and a bot lost before it was admitted still fails at the stage it died in.
    The untracked-workload escalation of an active bot now writes `workload_lost` instead of
    `left_alone`.
  - Runtime limit stops (`idle_timeout`, `max_lifetime`) signal the bot too, so they now end
    `workload_lost`.
