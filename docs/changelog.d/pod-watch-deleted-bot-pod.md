- **A bot Pod deleted before it started, or a bot that crashed without reporting itself, is reported
  within half a minute, not a quarter of an hour.**
  On Kubernetes the runtime now looks for each running workload's Pod every `RUNTIME_POD_WATCH_SEC`
  seconds (default 15, at least 10, `0` turns it off). A Pod that is gone on two looks in a row -
  deleted, or never started and being removed - is reported stopped, so the meeting fails as never
  started (`failure_stage` `requested`) at once instead of at the pre-active reconcile about 16 minutes
  later. A Pod that finished (Succeeded or Failed) is reported stopped on the first look with its own
  exit code, instead of staying `running` until its node is removed and then reading as exit 0. A lookup that fails (API server unreachable, RBAC, timeout, a 404 that does not name the Pod)
  is never taken for a gone Pod. A Pod that went while the runtime itself was restarting is still
  looked up by its own name and reaped the same way. Every kubectl call is bounded (reads 10 s, `run` 60 s, deletes 30 s),
  and a `run` that fails removes any Pod it may have made. `/health` gains a `pod_watch` row with
  the time of the last pass and whether it is stale; it never changes the health verdict.
  Two limits: the stopped event is posted once, as every runtime event is, so a reap that lands while
  meeting-api is restarting is picked up by the reconcile instead; and a bot re-adopted after a runtime
  restart carries no callback address, so its reap is recorded but reaches meeting-api only through the
  reconcile.
