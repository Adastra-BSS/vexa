"""The pod watch: a bot Pod that vanished from the cluster is reported stopped without anyone asking.

Three seams, all offline:

* ``K8sBackend.presences`` / ``exit_code`` over a faked ``subprocess.run`` - what one kubectl answer
  means, and above all that a lookup that FAILED is never read as a Pod that is gone;
* ``Runtime.reap_missing`` over a fake backend - a finished Pod stops its workload at once with its
  own exit code, two GONE answers in a row stop it as ``lost``; anything else waits;
* ``Runtime.get`` over ``K8sBackend.look`` - a Pod a read finds gone is ``lost``, never completed;
* the watch loop in ``__main__`` - off at interval 0, alive through a failing pass, and counting.
"""
from __future__ import annotations

import json
import subprocess
import threading
from typing import Optional

import pytest

from runtime_kernel import Runtime, RuntimeState, WorkloadSpec
from runtime_kernel import __main__ as entry
from runtime_kernel import k8s_backend
from runtime_kernel.backend import EXITED, GONE, PRESENT, UNKNOWN, WorkloadHandle
from runtime_kernel.k8s_backend import MANAGED_LABEL, WORKLOAD_ID_LABEL, K8sBackend
from runtime_kernel.models import StopReason
from runtime_kernel.profiles import Runnable

HANDLE = WorkloadHandle(id="mtg-1-abc", impl="vexa-mtg-1-abc")
NOT_FOUND = 'Error from server (NotFound): pods "vexa-mtg-1-abc" not found'
# What kubectl prints for a 404 that is not about the Pod at all - a proxy or front end in the way,
# or the core group not being served.
GENERIC_404 = "Error from server (NotFound): the server could not find the requested resource"


def fake_run(monkeypatch, *, returncode: int = 0, stdout: str = "", stderr: str = "", raises=None):
    """Make every kubectl call answer the same way, and record what was asked."""
    calls: list[dict] = []

    def run(argv, **kwargs):
        calls.append({"argv": argv, **kwargs})
        if raises is not None:
            raise raises
        return subprocess.CompletedProcess(argv, returncode, stdout=stdout, stderr=stderr)

    monkeypatch.setattr(k8s_backend.subprocess, "run", run)
    return calls


def pod_object(phase: str, *, workload_id: Optional[str] = "mtg-1-abc", deleting: bool = False,
               exit_code: Optional[int] = None) -> dict:
    labels = {MANAGED_LABEL: "true"}
    if workload_id is not None:
        labels[WORKLOAD_ID_LABEL] = workload_id
    metadata: dict = {"name": f"vexa-{workload_id}", "labels": labels}
    if deleting:
        metadata["deletionTimestamp"] = "2026-12-12T10:00:00Z"
    status: dict = {"phase": phase}
    if exit_code is not None:
        status["containerStatuses"] = [{"state": {"terminated": {"exitCode": exit_code}}}]
    return {"metadata": metadata, "status": status}


def pod(phase: str, **kwargs) -> str:
    return json.dumps(pod_object(phase, **kwargs))


def pod_list(*pods: dict) -> str:
    return json.dumps({"kind": "PodList", "items": list(pods)})


# ── kubectl ──────────────────────────────────────────────────────────────────


def test_every_kubectl_read_is_bounded_in_time(monkeypatch):
    calls = fake_run(monkeypatch, stdout=pod_list(pod_object("Running")))

    K8sBackend().presences()

    assert calls[0]["timeout"] == k8s_backend.KUBECTL_READ_TIMEOUT_SEC == 10


def test_creating_and_deleting_get_more_time_than_a_read(monkeypatch):
    """A `kubectl run` that outlives a read's budget may still create the Pod: cutting it short
    turns a slow spawn into a false start failure."""
    calls = fake_run(monkeypatch)

    K8sBackend().start("mtg-1-abc", Runnable(image="img"), {})
    K8sBackend().terminate(HANDLE)

    assert [(c["argv"][1], c["timeout"]) for c in calls] == [
        ("run", k8s_backend.KUBECTL_RUN_TIMEOUT_SEC),
        ("delete", k8s_backend.KUBECTL_DELETE_TIMEOUT_SEC),
    ]
    assert k8s_backend.KUBECTL_RUN_TIMEOUT_SEC == 60


def test_a_start_that_timed_out_removes_whatever_pod_it_may_have_made(monkeypatch):
    calls: list[list[str]] = []

    def run(argv, **kwargs):
        calls.append(argv)
        if argv[1] == "run":
            raise subprocess.TimeoutExpired(cmd="kubectl", timeout=kwargs["timeout"])
        return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")

    monkeypatch.setattr(k8s_backend.subprocess, "run", run)

    with pytest.raises(RuntimeError, match="timed out"):
        K8sBackend().start("mtg-1-abc", Runnable(image="img"), {})

    (cleanup,) = [argv for argv in calls if argv[1] == "delete"]
    assert cleanup[:4] == ["kubectl", "delete", "pod", "vexa-mtg-1-abc"]
    assert "--ignore-not-found" in cleanup and "--grace-period=0" in cleanup


def test_a_failed_cleanup_does_not_hide_why_the_start_failed(monkeypatch):
    def run(argv, **kwargs):
        if argv[1] == "run":
            return subprocess.CompletedProcess(argv, 1, stdout="", stderr="Error from server: etcdserver: request timed out")
        raise OSError("kubectl vanished")

    monkeypatch.setattr(k8s_backend.subprocess, "run", run)

    with pytest.raises(RuntimeError, match="etcdserver"):
        K8sBackend().start("mtg-1-abc", Runnable(image="img"), {})


def test_a_start_refused_because_the_pod_exists_leaves_that_pod_alone(monkeypatch):
    calls: list[list[str]] = []

    def run(argv, **kwargs):
        calls.append(argv)
        return subprocess.CompletedProcess(
            argv, 1, stdout="", stderr='Error from server (AlreadyExists): pods "vexa-mtg-1-abc" already exists')

    monkeypatch.setattr(k8s_backend.subprocess, "run", run)

    with pytest.raises(RuntimeError, match="AlreadyExists"):
        K8sBackend().start("mtg-1-abc", Runnable(image="img"), {})

    assert [argv[1] for argv in calls] == ["run"]


# ── presences ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("pod", "expected"),
    [
        (pod_object("Running"), (PRESENT, None)),
        (pod_object("Pending"), (PRESENT, None)),
        # A started bot being deleted is still leaving the meeting; its own exit path reports it.
        (pod_object("Running", deleting=True), (PRESENT, None)),
        # A finished Pod stays on the cluster until its node goes; its exit code says how it ended.
        (pod_object("Succeeded"), (EXITED, 0)),
        (pod_object("Failed", exit_code=137), (EXITED, 137)),
        (pod_object("Failed"), (EXITED, 1)),
        # A finished Pod that was deleted was taken by something other than stop(): gone, whatever
        # its exit code - a SIGTERMed bot exits 0 after leaving a meeting it was still recording.
        (pod_object("Failed", deleting=True, exit_code=2), (GONE, 2)),
        (pod_object("Succeeded", deleting=True), (GONE, 0)),
        # Never started and being removed: it will never run, and on a dead node may never go away.
        (pod_object("Pending", deleting=True), (GONE, None)),
        (pod_object("Unknown"), (PRESENT, None)),
    ],
    ids=["running", "pending", "running-deleting", "succeeded", "failed-with-code", "failed-no-code",
         "failed-deleting", "succeeded-deleting", "pending-deleting", "phase-unknown"],
)
def test_each_listed_pod_answers_for_its_workload(monkeypatch, pod, expected):
    fake_run(monkeypatch, stdout=pod_list(pod))

    assert K8sBackend().presences() == {"mtg-1-abc": expected}


def test_one_list_per_pass_answers_for_every_bot(monkeypatch):
    """However many bots run, a pass costs the API server one labelled list."""
    calls = fake_run(monkeypatch, stdout=pod_list(
        pod_object("Running", workload_id="w1"),
        pod_object("Failed", workload_id="w2", exit_code=3),
        pod_object("Running", workload_id=None),
    ))

    looks = K8sBackend().presences()

    assert looks == {"w1": (PRESENT, None), "w2": (EXITED, 3)}
    (call,) = calls
    assert call["argv"][1:6] == ["get", "pods", "-l", f"{MANAGED_LABEL}=true", "-o"]


def test_a_workload_with_no_pod_is_absent_from_the_answer(monkeypatch):
    fake_run(monkeypatch, stdout=pod_list())

    assert K8sBackend().presences() == {}


@pytest.mark.parametrize(
    "answer",
    [
        {"returncode": 1, "stderr": GENERIC_404},
        {"returncode": 1, "stderr": "error: You must be logged in to the server (Unauthorized)"},
        {"returncode": 1, "stderr": 'pods is forbidden: User cannot list resource "pods"'},
        {"returncode": 1, "stderr": "Unable to connect to the server: dial tcp: i/o timeout"},
        {"stdout": "<html>502 Bad Gateway</html>"},
        {"stdout": json.dumps({"items": None})},
        {"stdout": "null"},
    ],
    ids=["generic-404", "unauthorized", "forbidden", "unreachable", "not-json", "no-items", "null"],
)
def test_a_list_that_cannot_be_read_is_no_answer_not_every_pod_gone(monkeypatch, answer):
    fake_run(monkeypatch, **answer)

    assert K8sBackend().presences() is None


def test_a_list_that_timed_out_is_no_answer(monkeypatch):
    fake_run(monkeypatch, raises=subprocess.TimeoutExpired(cmd="kubectl", timeout=10))

    assert K8sBackend().presences() is None


# ── exit_code ────────────────────────────────────────────────────────────────


def test_a_pod_that_is_not_found_has_exited(monkeypatch):
    fake_run(monkeypatch, returncode=1, stderr=NOT_FOUND)

    assert K8sBackend().exit_code(HANDLE) == 0


@pytest.mark.parametrize(
    "stderr",
    ["error: You must be logged in to the server (Unauthorized)", "Unable to connect to the server: EOF"],
)
def test_a_failed_lookup_is_not_an_exit(monkeypatch, stderr):
    """Read as an exit, a failed lookup would complete a bot that is still in its meeting."""
    fake_run(monkeypatch, returncode=1, stderr=stderr)

    assert K8sBackend().exit_code(HANDLE) is None


def test_a_timed_out_lookup_is_not_an_exit(monkeypatch):
    fake_run(monkeypatch, raises=subprocess.TimeoutExpired(cmd="kubectl", timeout=10))

    assert K8sBackend().exit_code(HANDLE) is None


def test_a_404_that_is_not_about_the_pod_is_not_an_exit(monkeypatch):
    fake_run(monkeypatch, returncode=1, stderr=GENERIC_404)

    assert K8sBackend().exit_code(HANDLE) is None


@pytest.mark.parametrize("stdout", ["<html>502 Bad Gateway</html>", json.dumps({"status": None}), "null"])
def test_an_unreadable_pod_is_not_an_exit(monkeypatch, stdout):
    fake_run(monkeypatch, stdout=stdout)

    assert K8sBackend().exit_code(HANDLE) is None


def test_a_finished_pod_that_was_deleted_has_exited_with_its_own_code(monkeypatch):
    fake_run(monkeypatch, stdout=pod("Failed", deleting=True, exit_code=143))

    assert K8sBackend().exit_code(HANDLE) == 143


# ── look ─────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("kwargs", "expected"),
    [
        ({"returncode": 1, "stderr": NOT_FOUND}, (GONE, None)),
        ({"returncode": 1, "stderr": GENERIC_404}, (UNKNOWN, None)),
        ({"returncode": 1, "stderr": "error: You must be logged in to the server (Unauthorized)"}, (UNKNOWN, None)),
        ({"stdout": "<html>502 Bad Gateway</html>"}, (UNKNOWN, None)),
        ({"stdout": pod("Running")}, (PRESENT, None)),
        ({"stdout": pod("Running", deleting=True)}, (PRESENT, None)),
        ({"stdout": pod("Succeeded")}, (EXITED, 0)),
        ({"stdout": pod("Succeeded", deleting=True)}, (GONE, 0)),
    ],
    ids=["not-found", "generic-404", "unauthorized", "not-json", "running", "running-deleting",
         "succeeded", "succeeded-deleting"],
)
def test_one_pod_answers_as_the_list_does_with_not_found_as_gone(monkeypatch, kwargs, expected):
    fake_run(monkeypatch, **kwargs)

    assert K8sBackend().look(HANDLE) == expected


class LookBackend:
    """A backend that answers ``look`` for every workload with one scripted answer."""

    name = "k8s"

    def __init__(self, answer: tuple[str, Optional[int]]) -> None:
        self.answer = answer

    def start(self, workload_id, runnable, env, resources=None):
        return WorkloadHandle(id=workload_id, impl=f"pod-{workload_id}")

    def look(self, h):
        return self.answer

    def exit_code(self, h):
        raise AssertionError("get() reads look() when the backend has one")

    def terminate(self, h):
        pass

    def kill(self, h):
        pass

    def cleanup(self, h):
        pass


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        ((GONE, None), (RuntimeState.stopped, None, StopReason.lost)),
        ((GONE, 0), (RuntimeState.stopped, 0, StopReason.lost)),
        ((EXITED, 0), (RuntimeState.stopped, 0, StopReason.completed)),
        ((EXITED, 1), (RuntimeState.stopped, 1, StopReason.failed)),
        ((PRESENT, None), (RuntimeState.running, None, None)),
        ((UNKNOWN, None), (RuntimeState.running, None, None)),
    ],
    ids=["gone", "gone-after-exit-0", "exited-0", "exited-1", "present", "unknown"],
)
def test_a_read_reports_a_pod_taken_away_as_lost_and_a_finished_one_by_its_code(answer, expected):
    events: list = []
    rt = Runtime(backend=LookBackend(answer), profiles={"bot": Runnable(image="img")},
                 on_event=events.append, grace_sec=0.1)
    rt.create(WorkloadSpec(workloadId="w1", profile="bot", env={}))

    status = rt.get("w1")

    assert (status.state, status.exitCode, status.stopReason) == expected


# ── reap_missing ─────────────────────────────────────────────────────────────


class FakeBackend:
    """A backend whose Pods answer ``presences`` from a script, one answer per workload per pass.
    A scripted GONE leaves the workload out of the answer, as a Pod missing from the list does."""

    name = "k8s"

    def __init__(self, answers: Optional[dict[str, list[str]]] = None,
                 codes: Optional[dict[str, Optional[int]]] = None) -> None:
        self.answers = answers or {}
        self.codes = codes or {}
        self.started: list[str] = []
        self.passes = 0

    def start(self, workload_id, runnable, env, resources=None):
        if workload_id not in self.started:
            self.started.append(workload_id)
        return WorkloadHandle(id=workload_id, impl=f"pod-{workload_id}")

    def exit_code(self, h):
        return self.codes.get(h.id)

    def next_answer(self, workload_id: str) -> str:
        queue = self.answers.get(workload_id) or [PRESENT]
        return queue.pop(0) if len(queue) > 1 else queue[0]

    def presences(self):
        self.passes += 1
        looks = {}
        for workload_id in self.started:
            answer = self.next_answer(workload_id)
            if answer != GONE:
                looks[workload_id] = (answer, self.codes.get(workload_id) if answer == EXITED else None)
        return looks

    def terminate(self, h):
        pass

    def kill(self, h):
        pass

    def cleanup(self, h):
        pass


def running(backend, *workload_ids: str) -> tuple[Runtime, list]:
    events: list = []
    rt = Runtime(backend=backend, profiles={"bot": Runnable(image="img")}, on_event=events.append, grace_sec=0.1)
    for wid in workload_ids:
        rt.create(WorkloadSpec(workloadId=wid, profile="bot", env={}))
    events.clear()
    return rt, events


def test_a_pod_gone_twice_in_a_row_is_stopped_as_lost():
    rt, events = running(FakeBackend({"w1": [GONE, GONE]}), "w1")

    rt.reap_missing()
    assert rt.store.get("w1").status.state is RuntimeState.running
    assert events == []

    stats = rt.reap_missing()

    status = rt.store.get("w1").status
    assert status.state is RuntimeState.stopped
    # No exit code to report, and never a clean exit: meeting-api fails an active meeting on `lost`.
    assert (status.exitCode, status.stopReason) == (None, StopReason.lost)
    (event,) = events
    assert (event.workloadId, event.state, event.exitCode, event.stopReason) == (
        "w1", RuntimeState.stopped, None, StopReason.lost)
    assert stats == {"seen": 1, "reaped": 1, "unknown": 0, "errors": 0, "reaped_ids": ["w1"]}


@pytest.mark.parametrize(
    ("code", "reason"), [(1, StopReason.failed), (137, StopReason.failed), (0, StopReason.completed)],
)
def test_a_pod_that_finished_is_stopped_at_once_with_its_own_exit_code(code, reason):
    """A bot that crashed before it could report itself is only noticed this way: its Pod stays on
    the cluster, Failed, until the node goes. A finished phase never changes back, so one look is
    enough."""
    rt, events = running(FakeBackend({"w1": [EXITED]}, codes={"w1": code}), "w1")

    stats = rt.reap_missing()

    status = rt.store.get("w1").status
    assert (status.state, status.exitCode, status.stopReason) == (RuntimeState.stopped, code, reason)
    (event,) = events
    assert (event.workloadId, event.state, event.exitCode, event.stopReason) == (
        "w1", RuntimeState.stopped, code, reason)
    assert stats == {"seen": 1, "reaped": 1, "unknown": 0, "errors": 0, "reaped_ids": ["w1"]}


def test_a_finished_pod_whose_exit_code_cannot_be_read_is_no_answer():
    rt, events = running(FakeBackend({"w1": [EXITED]}, codes={"w1": None}), "w1")

    stats = rt.reap_missing()

    assert rt.store.get("w1").status.state is RuntimeState.running
    assert events == []
    assert stats == {"seen": 1, "reaped": 0, "unknown": 1, "errors": 0, "reaped_ids": []}


def test_a_finished_pod_clears_a_gone_count_it_did_not_complete():
    rt, events = running(FakeBackend({"w1": [GONE, EXITED]}, codes={"w1": None}), "w1")

    rt.reap_missing()
    rt.reap_missing()

    assert rt._gone_looks == {}
    assert events == []


@pytest.mark.parametrize("between", [UNKNOWN, PRESENT])
def test_an_answer_that_is_not_gone_starts_the_count_again(between):
    rt, events = running(FakeBackend({"w1": [GONE, between, GONE, PRESENT]}), "w1")

    for _ in range(3):
        rt.reap_missing()

    assert rt.store.get("w1").status.state is RuntimeState.running
    assert events == []


def test_unknown_never_stops_anything():
    rt, events = running(FakeBackend({"w1": [UNKNOWN]}), "w1")

    stats = [rt.reap_missing() for _ in range(5)][-1]

    assert rt.store.get("w1").status.state is RuntimeState.running
    assert events == []
    assert stats == {"seen": 1, "reaped": 0, "unknown": 1, "errors": 0, "reaped_ids": []}


def test_only_running_workloads_are_judged():
    backend = FakeBackend({"w1": [GONE], "w2": [GONE]})
    rt, events = running(backend, "w1", "w2")
    rt.stop("w2")
    events.clear()

    rt.reap_missing()
    stats = rt.reap_missing()

    assert stats["seen"] == 1
    assert [(e.workloadId, e.state) for e in events] == [("w1", RuntimeState.stopped)]


def test_every_running_workload_is_judged_from_one_look_per_pass():
    backend = FakeBackend({"w1": [GONE], "w2": [PRESENT], "w3": [EXITED]}, codes={"w3": 1})
    rt, events = running(backend, "w1", "w2", "w3")

    first = rt.reap_missing()
    rt.reap_missing()

    assert backend.passes == 2
    assert first["seen"] == 3
    assert sorted((e.workloadId, e.stopReason) for e in events) == [
        ("w1", StopReason.lost), ("w3", StopReason.failed)]


def test_a_workload_stopped_between_the_lookup_and_the_reap_is_left_to_its_stop():
    """stop() moves the record off running before it deletes the Pod, and the reap re-reads the
    record under the kernel lock before writing, so a stop in flight is never reported twice."""
    backend = FakeBackend({"w1": [GONE]})
    rt, events = running(backend, "w1")
    rt.reap_missing()
    real_presences = backend.presences

    def presences_racing_a_stop():
        looks = real_presences()
        rt.stop("w1")
        return looks

    backend.presences = presences_racing_a_stop
    events.clear()

    rt.reap_missing()

    assert [(e.state, e.stopReason) for e in events] == [
        (RuntimeState.stopping, None),
        (RuntimeState.stopped, StopReason.stopped),
    ]


def test_a_look_that_raises_is_no_answer():
    backend = FakeBackend()

    def presences():
        raise RuntimeError("kubectl not on PATH")

    backend.presences = presences
    rt, events = running(backend, "w1")

    stats = [rt.reap_missing() for _ in range(3)][-1]

    assert rt.store.get("w1").status.state is RuntimeState.running
    assert events == []
    assert (stats["unknown"], stats["reaped"]) == (1, 0)


def test_a_look_that_could_not_be_read_is_no_answer_for_any_workload():
    backend = FakeBackend()
    backend.presences = lambda: None
    rt, events = running(backend, "w1", "w2")

    stats = [rt.reap_missing() for _ in range(3)][-1]

    assert [rt.store.get(w).status.state for w in ("w1", "w2")] == [RuntimeState.running] * 2
    assert events == []
    assert (stats["unknown"], stats["reaped"]) == (2, 0)


def test_a_pod_that_went_while_the_runtime_was_down_is_still_reaped():
    """After a restart ``find`` hands out a handle only for a Pod that exists, so a Pod deleted while
    the runtime was down - the start watchdog's delete during a rollout - has none. The watch needs
    no handle: the workload is missing from the list, and the GONE rule applies as for any other."""
    backend = FakeBackend({"w1": [GONE, GONE]})
    rt, events = running(backend, "w1")
    rt._handles.clear()  # noqa: SLF001 - a restarted runtime
    backend.find = lambda workload_id: None  # type: ignore[attr-defined]

    rt.reap_missing()
    stats = rt.reap_missing()

    assert [(e.workloadId, e.state, e.stopReason) for e in events] == [
        ("w1", RuntimeState.stopped, StopReason.lost)]
    assert stats["reaped_ids"] == ["w1"]


def test_one_workload_that_cannot_be_reaped_does_not_stop_the_others():
    backend = FakeBackend({"w1": [GONE], "w2": [GONE]})
    rt, events = running(backend, "w1", "w2")
    real_mark = rt._mark_lost  # noqa: SLF001

    def mark(workload_id, code):
        if workload_id == "w1":
            raise RuntimeError("redis went away")
        return real_mark(workload_id, code)

    rt._mark_lost = mark  # noqa: SLF001
    rt.reap_missing()

    stats = rt.reap_missing()

    assert stats["reaped_ids"] == ["w2"]
    assert stats["errors"] == 1
    assert [(e.workloadId, e.state) for e in events] == [("w2", RuntimeState.stopped)]


def test_a_stop_clears_the_count_so_a_new_workload_of_the_same_id_starts_from_zero():
    backend = FakeBackend({"w1": [GONE, PRESENT, GONE, GONE]})
    rt, events = running(backend, "w1")
    rt.reap_missing()                                    # one GONE look on the first incarnation
    rt.stop("w1")
    rt.create(WorkloadSpec(workloadId="w1", profile="bot", env={}))
    events.clear()

    rt.reap_missing()                                    # PRESENT
    rt.reap_missing()                                    # GONE, the first for this incarnation

    assert rt.store.get("w1").status.state is RuntimeState.running
    assert events == []


def test_a_destroy_takes_the_workload_off_running_before_its_pod_goes():
    """The watch must never take the deletion a destroy makes for a workload that vanished."""
    backend = FakeBackend({"w1": [GONE]})
    rt, events = running(backend, "w1")
    rt.reap_missing()
    seen_during_cleanup: list[RuntimeState] = []

    def cleanup(h):
        seen_during_cleanup.append(rt.store.get("w1").status.state)
        rt.reap_missing()

    backend.cleanup = cleanup
    events.clear()

    rt.destroy("w1")

    assert seen_during_cleanup == [RuntimeState.destroyed]
    assert [e.state for e in events] == [RuntimeState.destroyed]


def test_a_destroy_during_a_stop_is_not_undone_by_the_stop():
    """stop() deletes the Pod outside the lock. A destroy() landing then owns the ending, and the
    stop's closing write must not turn the destroyed workload back into a stopped one."""
    backend = FakeBackend(codes={"w1": 0})
    rt, events = running(backend, "w1")

    def terminate(h):
        rt.destroy("w1")

    backend.terminate = terminate

    status = rt.stop("w1")

    assert status.state is RuntimeState.destroyed
    assert rt.store.get("w1").status.state is RuntimeState.destroyed
    assert [e.state for e in events] == [RuntimeState.stopping, RuntimeState.destroyed]


class GatedBackend(FakeBackend):
    """A backend whose second look holds until the test lets it go, so another thread can act on the
    same workload in between - deterministically."""

    def __init__(self) -> None:
        super().__init__({"w1": [GONE]})
        self.looked = threading.Event()
        self.proceed = threading.Event()
        self.looks = 0
        self.gone_for_get = False

    def presences(self):
        self.looks += 1
        if self.looks == 2:
            self.looked.set()
            self.proceed.wait(timeout=5)
        return {}

    def exit_code(self, h):
        return 0 if self.gone_for_get else None


def test_a_read_and_the_watch_finding_the_same_gone_pod_report_it_once():
    backend = GatedBackend()
    rt, events = running(backend, "w1")
    rt.reap_missing()
    watch = threading.Thread(target=rt.reap_missing)
    watch.start()
    assert backend.looked.wait(timeout=5)

    backend.gone_for_get = True
    rt.get("w1")                                         # an API read finds the Pod gone first
    backend.proceed.set()
    watch.join(timeout=5)

    assert not watch.is_alive()
    assert [(e.state, e.exitCode) for e in events] == [(RuntimeState.stopped, 0)]


def test_a_backend_without_presences_is_never_reaped():
    class Plain(FakeBackend):
        presences = None  # type: ignore[assignment]

    rt, events = running(Plain(), "w1")

    assert rt.reap_missing() == {"seen": 0, "reaped": 0, "unknown": 0, "errors": 0, "reaped_ids": []}
    assert events == []


# ── the watch loop ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("value", "expected"),
    [(None, 15.0), ("30", 30.0), ("0", 0.0), ("junk", 15.0), ("-5", 0.0), ("3", 10.0), ("10", 10.0)],
)
def test_the_interval_comes_from_the_environment(monkeypatch, value, expected):
    if value is None:
        monkeypatch.delenv("RUNTIME_POD_WATCH_SEC", raising=False)
    else:
        monkeypatch.setenv("RUNTIME_POD_WATCH_SEC", value)

    assert entry._pod_watch_interval() == expected


def test_interval_zero_starts_no_watch(monkeypatch):
    monkeypatch.setenv("RUNTIME_POD_WATCH_SEC", "0")
    rt, _ = running(FakeBackend())

    assert entry._start_pod_watch(rt) is None


def test_a_backend_that_cannot_see_its_pods_starts_no_watch(monkeypatch):
    class Plain(FakeBackend):
        presences = None  # type: ignore[assignment]

    monkeypatch.setenv("RUNTIME_POD_WATCH_SEC", "15")
    rt, _ = running(Plain())

    assert entry._start_pod_watch(rt) is None


class FlakyRuntime:
    def __init__(self) -> None:
        self.passes = 0

    def reap_missing(self) -> dict:
        self.passes += 1
        if self.passes == 1:
            raise RuntimeError("redis went away")
        return {"seen": 2, "reaped": 1, "unknown": 1, "reaped_ids": [f"w{self.passes}"]}


def events(capsys) -> list[dict]:
    out = capsys.readouterr().out
    return [json.loads(line) for line in out.splitlines() if line.startswith("{")]


def test_a_failing_pass_does_not_end_the_watch(capsys):
    rt = FlakyRuntime()
    sleeps: list[float] = []

    entry._pod_watch_loop(rt, 15.0, sleep=sleeps.append, passes=3)

    assert rt.passes == 3
    assert sleeps == [15.0, 15.0, 15.0]
    (failed,) = [e for e in events(capsys) if e["event"] == "pod_watch_pass_failed"]
    assert failed["level"] == "warning"
    assert "redis went away" in failed["fields"]["error"]


def test_every_reaped_workload_is_named(capsys):
    entry._pod_watch_loop(FlakyRuntime(), 15.0, sleep=lambda _: None, passes=2)

    reaped = [e["fields"]["workload_id"] for e in events(capsys) if e["event"] == "workload_reaped"]
    assert reaped == ["w2"]


def test_the_watch_says_it_is_alive_every_five_minutes(capsys):
    rt = FlakyRuntime()
    clock = iter([0.0, 100.0, 200.0, 301.0, 400.0])

    entry._pod_watch_loop(rt, 15.0, sleep=lambda _: None, passes=4, monotonic=lambda: next(clock))

    heartbeats = [e["fields"] for e in events(capsys) if e["event"] == "pod_watch_heartbeat"]
    # The clock reads 0 at the start, then once after each pass: the third pass (301 s) crosses 300.
    assert heartbeats == [
        {"passes": 3, "seen": 4, "reaped": 2, "unknown": 2, "errors": 0, "failed": 1, "interval_s": 15.0}
    ]


def test_the_watch_runs_in_its_own_thread(monkeypatch):
    monkeypatch.setenv("RUNTIME_POD_WATCH_SEC", "10")
    backend = FakeBackend({"w1": [PRESENT]})
    rt, _ = running(backend, "w1")

    thread = entry._start_pod_watch(rt)

    assert thread is not None and thread.daemon and thread.is_alive()
    for _ in range(100):
        if backend.passes:
            break
        threading.Event().wait(0.02)
    assert backend.passes >= 1


class BrokenLog:
    def __init__(self) -> None:
        self.calls = 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        raise OSError("stdout closed")


def test_a_log_line_that_cannot_be_written_does_not_end_the_watch(monkeypatch):
    from runtime_kernel import obs

    broken = BrokenLog()
    monkeypatch.setattr(obs, "log_event", broken)
    rt = FlakyRuntime()
    clock = iter([0.0, 400.0, 800.0, 1200.0])

    entry._pod_watch_loop(rt, 15.0, sleep=lambda _: None, passes=3, monotonic=lambda: next(clock))

    assert rt.passes == 3
    assert broken.calls > 0


def test_the_state_says_when_the_watch_last_completed_a_pass():
    clock = [1000.0]
    state = entry.PodWatchState(15.0, monotonic=lambda: clock[0], wall=lambda: 1_765_000_000.0)

    assert state.status()["stale"] is False
    clock[0] = 1000.0 + 4 * 15.0 + 1
    assert state.status()["stale"] is True

    state.mark_pass()
    clock[0] += 5
    status = state.status()
    assert (status["stale"], status["age_s"], status["interval_s"]) == (False, 5.0, 15.0)
    assert status["last_pass_at"].endswith("Z")


def test_the_loop_marks_every_pass_on_the_state():
    state = entry.PodWatchState(15.0)
    entry._pod_watch_loop(FlakyRuntime(), 15.0, sleep=lambda _: None, passes=2, state=state)

    assert state.passes == 2


def test_health_carries_the_watch_without_changing_the_verdict():
    from fastapi.testclient import TestClient

    from runtime_kernel.api import create_app

    clock = [0.0]
    state = entry.PodWatchState(15.0, monotonic=lambda: clock[0])
    client = TestClient(create_app(Runtime(profiles={}), pod_watch_status=state.status))

    fresh = client.get("/health")
    clock[0] = 1000.0
    stale = client.get("/health")

    assert fresh.status_code == stale.status_code == 200
    assert fresh.json()["pod_watch"]["stale"] is False
    assert stale.json()["pod_watch"]["stale"] is True
    assert "pod_watch" not in TestClient(create_app(Runtime(profiles={}))).get("/health").json()


def test_the_watch_starts_only_once_the_event_sink_is_attached(monkeypatch):
    """Started before create_app chains the callback sink, a reap in the first pass would be emitted
    to nobody."""
    import inspect

    source = inspect.getsource(entry.build_production_app)
    assert source.index("create_app(") < source.index("_start_pod_watch(")


def test_events_from_the_watch_thread_and_the_api_never_share_a_delivery_key():
    """The watch emits from its own thread while API threads emit too; two events given one key
    would overwrite each other in the pending store and one would never be delivered."""
    from runtime_kernel.callbacks import CallbackQueue

    queue = CallbackQueue(poster=lambda url, event, headers: 503)
    workers = [
        threading.Thread(target=lambda: [queue.enqueue("http://x", {"n": i}) for i in range(300)])
        for _ in range(8)
    ]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()

    assert queue.pending_count() == 8 * 300
