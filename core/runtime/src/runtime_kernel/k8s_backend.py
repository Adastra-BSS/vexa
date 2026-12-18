"""K8sBackend — runs a workload as a real Kubernetes Pod (the cluster substrate). Uses the kubectl CLI
via subprocess (no client lib), matching the DockerBackend approach. Implements the same Backend port,
so the kernel's runtime.v1 lifecycle is identical to process/docker. A workload is a bare Pod with
restart=Never; the kernel owns restart policy, so the Pod must not resurrect itself."""
from __future__ import annotations

import json
import os
import subprocess
from typing import Optional

from .backend import EXITED, GONE, PRESENT, UNKNOWN, WorkloadHandle
from .mounts import k8s_volume_mounts
from .profiles import Runnable

MANAGED_LABEL = "runtime.managed"
WORKLOAD_ID_LABEL = "runtime.workload_id"

# The runtime's OWN scheduling constraints, serialized as JSON by the chart from
# global.tolerations / global.nodeSelector (see deployment-runtime.yaml). A spawned workload is a bare
# `kubectl run` Pod — NOT a Deployment child — so it inherits none of the runtime Deployment's
# scheduling directives; on an all-tainted pool it sits Pending forever and the meeting silently fails.
# These knobs let the spawn override carry the runtime's own constraints so the Pod schedules wherever
# the runtime itself is allowed to run.
TOLERATIONS_ENV = "RUNTIME_K8S_TOLERATIONS"      # JSON array of toleration objects
NODE_SELECTOR_ENV = "RUNTIME_K8S_NODE_SELECTOR"  # JSON object of node-label selectors

# A Pod's default /dev/shm is 64MB, which Chromium does not survive — the same reason the docker
# backend has always passed ShmSize (DOCKER_SHM_SIZE, default 2g). This is that knob's k8s
# counterpart: the size of the memory-backed emptyDir mounted at /dev/shm on every spawned Pod.
# Memory-backed means it counts against the container's memory limit, so a bot's limit must leave
# room for it.
SHM_SIZE_ENV = "RUNTIME_K8S_SHM_SIZE"
SHM_SIZE_DEFAULT = "2Gi"
SHM_VOLUME_NAME = "dshm"

# Every kubectl call is bounded: a hung API server must cost the caller one bounded wait, never a
# thread. A call that runs out is a failed call, and a failed lookup is never evidence a Pod is gone.
# Reads get 10 s. Calls that change the cluster get longer, because one cut short may still have
# taken effect: a `kubectl run` stopped at 10 s can leave a Pod that joins the meeting beside the
# retry the spawn's failure causes. A delete runs with --wait=false, so it waits for the API only.
KUBECTL_READ_TIMEOUT_SEC = 10
KUBECTL_RUN_TIMEOUT_SEC = 60
KUBECTL_DELETE_TIMEOUT_SEC = 30
_KUBECTL_TIMEOUTS = {"run": KUBECTL_RUN_TIMEOUT_SEC, "delete": KUBECTL_DELETE_TIMEOUT_SEC}


def _scheduling_json(env: dict[str, str], key: str, expected: type) -> Optional[object]:
    """Parse one scheduling knob (``key``) from ``env`` as JSON of ``expected`` shape. Unset or empty
    (the chart's default ``[]`` / ``{}`` serialize to ``"[]"`` / ``"{}"``) ⇒ None (no constraint,
    today's behaviour). Malformed JSON or a wrong shape is FATAL (raise) — a scheduling constraint
    silently dropped is exactly the bug this fixes (a stranded Pending Pod, a silent meeting failure),
    so it must fail loud at spawn, never fail open like the workspace mount set."""
    raw = env.get(key)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    try:
        value = json.loads(raw)
    except (json.JSONDecodeError, TypeError) as exc:
        raise ValueError(f"{key} is not valid JSON: {exc}") from exc
    if not isinstance(value, expected):
        raise ValueError(
            f"{key} must be a JSON {expected.__name__}, got {type(value).__name__}: {raw!r}"
        )
    return value or None                                 # empty [] / {} ⇒ treat as unset


def _runtime_scheduling_env() -> dict[str, str]:
    """The runtime's own scheduling knobs from its PROCESS env (set by the chart on the runtime
    Deployment). Overlaid onto the per-workload spawn env for ``pod_overrides`` — spec.env cannot
    carry these: it is built per-workload by different producers (meeting-api for a bot, agent-api for
    an agent worker), whereas the scheduling constraints are a property of the runtime/backend."""
    return {k: os.environ[k] for k in (TOLERATIONS_ENV, NODE_SELECTOR_ENV) if os.environ.get(k)}


def _without_env_values(arg: str) -> str:
    """A kubectl argument as it may be quoted in an error: an ``--env=NAME=value`` keeps its name
    and gives only the value's length. A workload's env carries free text, tokens and, for a bot,
    a whole picture as base64, and the error text ends up in the runtime's log."""
    if not arg.startswith("--env="):
        return arg
    name, separator, value = arg[len("--env="):].partition("=")
    return f"--env={name}=<{len(value)} characters>" if separator else arg


def _kubectl(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    timeout = _KUBECTL_TIMEOUTS.get(args[0] if args else "", KUBECTL_READ_TIMEOUT_SEC)
    try:
        r = subprocess.run(["kubectl", *args], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        r = subprocess.CompletedProcess(
            ["kubectl", *args], returncode=-1, stdout="", stderr=f"timed out after {timeout}s",
        )
    if check and r.returncode != 0:
        shown = " ".join(_without_env_values(arg) for arg in args)
        raise RuntimeError(f"kubectl {shown} failed: {r.stderr.strip()}")
    return r


def _pod_not_found(r: subprocess.CompletedProcess, pod: str) -> bool:
    """Whether a failed kubectl call failed because THIS Pod does not exist - the one failure that
    says anything about it. kubectl prints NotFound for any 404, including one from a proxy in the
    way or an API group not served ("the server could not find the requested resource"), so the
    Pod's own name must be in the message too. Auth, RBAC, network and timeouts say nothing."""
    stderr = r.stderr or ""
    return r.returncode != 0 and "(NotFound)" in stderr and f'pods "{pod}" not found' in stderr


def _finished_exit_code(status: dict) -> Optional[int]:
    """How a finished Pod ended: 0 for Succeeded; for Failed its container's own exit code, or 1 when
    none was recorded. None for a Pod that has not finished (scheduling, running, or a phase the
    kubelet could not report)."""
    phase = status.get("phase")
    if phase == "Succeeded":
        return 0
    if phase != "Failed":
        return None
    for cs in status.get("containerStatuses") or []:
        term = (cs.get("state") or {}).get("terminated")
        if term and "exitCode" in term:
            return int(term["exitCode"])
    return 1


def _presence(pod: dict) -> tuple[str, Optional[int]]:
    """What one Pod object says about its workload, with the exit code when it has finished.

    A Pod that finished on its own is EXITED. A Pod carrying a deletionTimestamp was deleted, and
    the runtime deletes only workloads it has already moved off ``running``, so a deleted Pod of a
    running workload was taken by something else - an eviction, a drain, an operator, a node going -
    and is GONE: finished (with its exit code) or never started. A Pod that started and is being
    deleted is PRESENT: it is still leaving the meeting, and reports itself when it finishes."""
    meta = pod.get("metadata") or {}
    status = pod.get("status") or {}
    deleting = bool(meta.get("deletionTimestamp"))
    code = _finished_exit_code(status)
    if code is not None:
        return (GONE if deleting else EXITED), code
    if deleting and status.get("phase") == "Pending":
        return GONE, None
    return PRESENT, None


def _stop_grace_sec() -> int:
    """Graceful-delete window (SIGTERM → SIGKILL). Same env knob as the Docker backend
    (RUNTIME_STOP_GRACE_SEC, default 30) so a live meeting bot can honour SIGTERM — leave the
    meeting, flush, POST its terminal callback (<25s by its own watchdog) — before the kubelet
    SIGKILLs it."""
    try:
        return max(1, int(float(os.getenv("RUNTIME_STOP_GRACE_SEC", "30"))))
    except ValueError:
        return 30


def _k8s_resources(resources) -> Optional[dict]:
    """``WorkloadSpec.resources`` → a Pod container's ``resources`` block, or None when nothing was
    asked for.

    requests == limits deliberately: a bot pool autoscales on schedulability, so a Pod with no
    REQUESTS tells the autoscaler nothing (nodes never scale up and bots pack until they OOM each
    other), while a request below the limit lets a node accept more bots than it was sized for. Equal
    values make each bot Guaranteed QoS and make per-node packing exactly what the pool was sized for.

    Only what the spec names is emitted — inventing a cpu limit for a memory-only spec would throttle
    the browser. GPU is limits-only: the device plugin exposes it as an extended resource, and a
    requests entry for it is invalid."""
    if resources is None:
        return None
    requests: dict[str, str] = {}
    limits: dict[str, str] = {}
    if resources.cpu is not None:
        requests["cpu"] = limits["cpu"] = str(resources.cpu)
    if resources.memoryMb is not None:
        requests["memory"] = limits["memory"] = f"{resources.memoryMb}Mi"
    if resources.gpu is not None:
        limits["nvidia.com/gpu"] = str(resources.gpu)
    if not requests and not limits:
        return None
    out: dict = {}
    if requests:
        out["requests"] = requests
    if limits:
        out["limits"] = limits
    return out


def pod_overrides(env: dict[str, str], *, container_name: str, resources=None) -> Optional[dict]:
    """The ``kubectl run --overrides`` spec for a spawned Pod, built from the SAME env. It carries
    four seams:

      * ``/dev/shm`` — a memory-backed emptyDir, because a Pod's default 64MB kills Chromium. This is
        the one seam that is UNCONDITIONAL, and deliberately so: a plain meeting bot carries no PVC,
        no scheduling constraints and often no resources, and it is exactly the workload that needs
        the shm. Gating it on any other seam would hand it to every workload except the browser;
      * the workspace store mount set (WP-A1.1): the store PVC (``VEXA_WORKSPACE_MOUNT_SOURCE`` = the
        claim name on k8s) exposes every in-store workspace via per-mount subPath volumeMounts;
      * ``resources`` — the spec's requests/limits (see ``_k8s_resources``);
      * the runtime's scheduling constraints (``RUNTIME_K8S_TOLERATIONS`` / ``RUNTIME_K8S_NODE_SELECTOR``)
        so the bare ``kubectl run`` Pod — which inherits none of the runtime Deployment's scheduling —
        lands where the runtime itself is allowed to run instead of stranding Pending on a tainted pool.

    Because the shm mount is unconditional this NEVER returns None any more (the Optional stays for
    the port's shape). It also always emits a ``containers`` entry, which is only survivable under
    ``--override-type=strategic`` — see ``K8sBackend.start``. Pure/env-driven → unit-tested offline
    (no kubectl)."""
    pvc = env.get("VEXA_WORKSPACE_MOUNT_SOURCE")
    root = env.get("VEXA_WORKSPACE_MOUNT_TARGET")
    volumes, volume_mounts = k8s_volume_mounts(env, pvc_name=pvc or "", store_target=root or "")
    tolerations = _scheduling_json(env, TOLERATIONS_ENV, list)
    node_selector = _scheduling_json(env, NODE_SELECTOR_ENV, dict)

    shm_size = (env.get(SHM_SIZE_ENV) or "").strip() or SHM_SIZE_DEFAULT
    volumes = [*volumes, {"name": SHM_VOLUME_NAME,
                          "emptyDir": {"medium": "Memory", "sizeLimit": shm_size}}]
    volume_mounts = [*volume_mounts, {"name": SHM_VOLUME_NAME, "mountPath": "/dev/shm"}]

    container: dict = {"name": container_name, "volumeMounts": volume_mounts}
    limits = _k8s_resources(resources)
    if limits:
        container["resources"] = limits

    spec: dict = {"containers": [container], "volumes": volumes}
    if tolerations:
        spec["tolerations"] = tolerations
    if node_selector:
        spec["nodeSelector"] = node_selector
    return {"spec": spec}


class K8sBackend:
    name = "k8s"

    def __init__(self, name_prefix: str = "vexa-", namespace: Optional[str] = None) -> None:
        self._prefix = name_prefix
        self._ns = namespace

    def _pname(self, workload_id: str) -> str:
        return f"{self._prefix}{workload_id}"            # must be DNS-1123 (lowercase alnum + '-')

    def _ns_args(self) -> list[str]:
        return ["-n", self._ns] if self._ns else []

    def start(self, workload_id: str, runnable: Runnable, env: dict[str, str],
              resources=None) -> WorkloadHandle:
        if not runnable.image:
            raise ValueError("k8s backend requires an image")
        name = self._pname(workload_id)
        args = [
            "run", name, f"--image={runnable.image}", "--restart=Never",
            # Adoption labels (the orphaned-live-bot fix): a recreated runtime re-discovers its
            # still-running Pods by this label pair and re-registers them (see the kernel's adopt()).
            f"--labels={MANAGED_LABEL}=true,{WORKLOAD_ID_LABEL}={workload_id}",
            *self._ns_args(),
        ]
        for k, v in env.items():
            args += [f"--env={k}={v}"]
        # The --overrides spec carries the workspace mount set (WP-A1.1: the store PVC bound per-mount,
        # container name = Pod name for a `run` Pod) AND the runtime's own scheduling constraints. The
        # latter live in the runtime's PROCESS env (the chart sets them on the runtime Deployment), not
        # in the per-workload spec.env, so overlay them here; the workload's own --env (above) is left
        # untouched — scheduling shapes the Pod, it is not container config.
        overrides = pod_overrides({**env, **_runtime_scheduling_env()}, container_name=name,
                                  resources=resources)
        if overrides:
            # --override-type=strategic is LOAD-BEARING, not a preference. kubectl defaults to
            # `merge` (a JSON merge patch), which replaces the containers LIST wholesale: the entry
            # above would wipe the generated container's image, env and command and the API server
            # answers `spec.containers[0].image: Required value` — the spawn dies in <1s (witnessed
            # live on v0.12.8 staging). A strategic merge patch merges containers BY NAME, so an
            # entry carrying only `name` plus volumeMounts/resources AUGMENTS the generated
            # container. This is what makes /dev/shm and resource limits expressible at all.
            args += ["--override-type=strategic", "--overrides", json.dumps(overrides)]
        if runnable.command:
            args += ["--command", "--", *runnable.command]
        r = _kubectl(*args, check=False)
        if r.returncode != 0:
            # A run that failed may still have made the Pod (a timeout after the API accepted it),
            # and a Pod left behind joins the meeting beside the retry this failure causes. Removed
            # best-effort; a Pod that was already there under this name is not this start's to remove.
            if "(AlreadyExists)" not in (r.stderr or ""):
                try:
                    _kubectl("delete", "pod", name, "--ignore-not-found", "--grace-period=0", "--force",
                             "--wait=false", *self._ns_args(), check=False)
                except Exception:  # noqa: BLE001 — the cleanup must never hide why the start failed
                    pass
            shown = " ".join(_without_env_values(arg) for arg in args)
            raise RuntimeError(f"kubectl {shown} failed: {r.stderr.strip()}")
        return WorkloadHandle(id=workload_id, impl=name)

    def find(self, workload_id: str) -> Optional[WorkloadHandle]:
        """Re-derive a handle for a workload whose in-process handle was lost (restart): the Pod
        name is deterministic (``prefix + workload_id``); an existing Pod (any phase) is found."""
        name = self._pname(workload_id)
        r = _kubectl("get", "pod", name, "-o", "name", *self._ns_args(), check=False)
        if r.returncode != 0:
            return None
        return WorkloadHandle(id=workload_id, impl=name)

    def list_workload_containers(self) -> list[dict]:
        """Discover the workload Pods THIS backend spawned — for boot re-adoption. Label-selected
        only (``runtime.managed=true``): a name-prefix fallback is unsafe in a shared namespace
        (the chart's own service Pods can share the prefix), so Pods spawned by a pre-label runtime
        are not re-adopted. Never raises."""
        try:
            r = _kubectl(
                "get", "pods", "-l", f"{MANAGED_LABEL}=true", "-o", "json",
                *self._ns_args(), check=False,
            )
            if r.returncode != 0:
                return []
            out = []
            for pod in json.loads(r.stdout).get("items", []):
                meta = pod.get("metadata", {})
                wid = (meta.get("labels") or {}).get(WORKLOAD_ID_LABEL)
                if not wid:
                    continue
                phase = pod.get("status", {}).get("phase")
                running = phase in ("Pending", "Running")
                exit_code: Optional[int] = None
                if not running:
                    exit_code = 0 if phase == "Succeeded" else 1
                    for cs in pod.get("status", {}).get("containerStatuses", []):
                        term = cs.get("state", {}).get("terminated")
                        if term and "exitCode" in term:
                            exit_code = int(term["exitCode"])
                out.append({
                    "workload_id": wid,
                    "name": meta.get("name", self._pname(wid)),
                    "running": running,
                    "exit_code": exit_code,
                })
            return out
        except Exception:  # noqa: BLE001 — discovery is a boot aid; it must never crash the boot
            return []

    def presences(self) -> Optional[dict[str, tuple[str, Optional[int]]]]:
        """One look at every workload Pod this backend spawned, in a single labelled list: the
        answer and exit code for each workload id that has a Pod.

        Each Pod answers as ``_presence`` reads it. A workload with no Pod in the list is absent
        from the answer. None when the list could not be read - a
        timeout, an auth or RBAC refusal, an unreachable API server, a body that is not JSON - so a
        failed look never reads as every Pod being gone."""
        r = _kubectl("get", "pods", "-l", f"{MANAGED_LABEL}=true", "-o", "json", *self._ns_args(), check=False)
        if r.returncode != 0:
            return None
        try:
            body = json.loads(r.stdout)
        except (json.JSONDecodeError, TypeError):
            return None
        items = body.get("items") if isinstance(body, dict) else None
        if not isinstance(items, list):
            return None
        looks: dict[str, tuple[str, Optional[int]]] = {}
        for pod in items:
            if not isinstance(pod, dict):
                continue
            workload_id = ((pod.get("metadata") or {}).get("labels") or {}).get(WORKLOAD_ID_LABEL)
            if not workload_id:
                continue
            looks[workload_id] = _presence(pod)
        return looks

    def look(self, h: WorkloadHandle) -> tuple[str, Optional[int]]:
        """One workload's Pod, answered as ``presences`` answers it, with NotFound as GONE. Any other
        failed lookup is UNKNOWN: read as an exit, it would end a bot that is still in its meeting."""
        r = _kubectl("get", "pod", h._impl, "-o", "json", *self._ns_args(), check=False)  # type: ignore[attr-defined]
        if r.returncode != 0:
            return (GONE, None) if _pod_not_found(r, h._impl) else (UNKNOWN, None)  # type: ignore[attr-defined]
        try:
            pod = json.loads(r.stdout)
        except (json.JSONDecodeError, TypeError):
            return UNKNOWN, None
        if not isinstance(pod, dict) or not isinstance(pod.get("status"), dict):
            return UNKNOWN, None
        return _presence(pod)

    def exit_code(self, h: WorkloadHandle) -> Optional[int]:
        """None while the Pod runs or cannot be read. A Pod that is gone has stopped running: its own
        exit code when it finished, else 0. ``stop()`` waits on this for the deletion it made."""
        answer, code = self.look(h)
        if answer == EXITED:
            return code
        if answer == GONE:
            return 0 if code is None else code
        return None

    def terminate(self, h: WorkloadHandle) -> None:      # graceful: SIGTERM + grace, then SIGKILL
        _kubectl("delete", "pod", h._impl, f"--grace-period={_stop_grace_sec()}", "--wait=false",
                 *self._ns_args(), check=False)  # type: ignore[attr-defined]

    def kill(self, h: WorkloadHandle) -> None:           # force: immediate SIGKILL + drop the object
        _kubectl("delete", "pod", h._impl, "--grace-period=0", "--force", "--wait=false",
                 *self._ns_args(), check=False)  # type: ignore[attr-defined]

    def cleanup(self, h: WorkloadHandle) -> None:
        _kubectl("delete", "pod", h._impl, "--ignore-not-found", "--grace-period=0", "--force",
                 "--wait=false", *self._ns_args(), check=False)  # type: ignore[attr-defined]
